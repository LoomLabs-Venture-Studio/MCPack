/**
 * No token passthrough, end to end (plan 17-18, task 2; D-17-19, D-17-34,
 * threat TM-02, REQ-v2-no-token-passthrough).
 *
 * Every receiver past MCPack's edge is captured and deep-scanned
 * (`test/support/canary.ts`) for the caller's raw token, each of its three
 * JWS segments and a canary:
 *
 * - IE-8, build mode: the handler's `args` and full `ctx`, and everything a
 *   loopback upstream stub receives when the handler calls it with the
 *   deployment's own static credential.
 * - IE-8, wrap mode: every JSON-RPC message the wrapped `McpServer` receives
 *   (with its transport `extra`), its tool handler's `ctx`, and the same
 *   upstream stub called from that handler.
 * - The upstream stub is an independent receiver (QA W8-L1): each handler
 *   forwards everything it was given (its arguments and its whole `ctx`,
 *   serialized) to the stub, the way a careless handler would. So a token
 *   that reached a handler would also reach the stub, and the stub's own
 *   scan would fail; its liveness is asserted on the forwarded arguments.
 * - IE-8 and IG-9, fetch face: the same checks with the client driving the
 *   listener's public `fetch(Request)` entry point instead of its Node
 *   server (QA W8-L4).
 * - IE-8, `_meta` (21A-21b, RA-11 reversed for the listed keys only): the
 *   token from `Authorization` never appears in what a receiver gets as
 *   `_meta`; keys forged under MCPack's own names never go on; in these
 *   watch-mode apps an extension canary reaches the wrapped server, and no
 *   build handler yet (21A-22). Over HTTP and stdio.
 * - IE-8, stdio: the static principal path carries no token at all.
 * - IG-9 (e2e): what the SDK itself sees through a full app. A spy around the
 *   edge records the server factory's `ctx` and the request the edge hands to
 *   the SDK's Node adapter: `authInfo.token` is `REDACTED_TOKEN`, the request
 *   has no `Authorization` header, and the principal rides in `authInfo.extra`.
 *
 * Two tokens per run: the canary in a custom claim the deployment does not
 * allowlist (it must reach nothing), and the canary as `sub` (it must reach
 * nothing but the verified principal). Every token is minted per run from
 * in-memory keys; none is recorded.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import type { IncomingMessage, Server as NodeHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { Transport as ClientTransport } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';
import type { McpRequestContext, Transport } from '@modelcontextprotocol/server';
import { createOidcVerifier } from '../packages/mcpack-oidc/src/index.js';
import { createMCPackServer, mcpack } from '../src/index.js';
import { PRINCIPAL_KEY, REDACTED_TOKEN, principalFromAuthInfo } from '../src/transport/auth-info.js';
import type { NodeAdapterModule } from '../src/transport/http-edge.js';
import type { MCPackConfig, MCPackHandlerContext, MCPackHttpListener, MCPackServer } from '../src/types.js';
import { deepContains, newCanary } from './support/canary.js';
import { CLIENT_KINDS, SDK1_HTTP_AVAILABLE, assertEra, connectHttp, connectStdio } from './support/clients.js';
import type { ClientKind, ConnectedClient, ToolResult } from './support/clients.js';
import { AUDIENCE_MCP, startIssuerServer } from './support/identity-kit.js';
import type { IssuerServer, TestIssuer } from './support/identity-kit.js';
import { createStdioPair } from './support/line-transport.js';

// ─── IG-9 spy: what the SDK receives from the edge ─────────────────────────────

/** One request the edge handed to the SDK's Node adapter. */
interface HandedOff {
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly auth: unknown;
  readonly parsedBody: unknown;
}

const sdkSeen = vi.hoisted(() => ({
  factory: [] as unknown[],
  handedOff: [] as unknown[],
}));

// Every HTTP edge in this file is created with a spy factory and a spy Node
// adapter around the real ones; the edge's own checks are unchanged.
vi.mock('../src/transport/http-edge.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/transport/http-edge.js')>();
  const spyAdapter = async (): Promise<NodeAdapterModule> => {
    const node = (await import('@modelcontextprotocol/node')) as unknown as NodeAdapterModule;
    return {
      toNodeHandler: (handler, options) => {
        const inner = node.toNodeHandler(handler, options);
        return (req, res, parsedBody) => {
          sdkSeen.handedOff.push({ headers: { ...req.headers }, auth: req.auth, parsedBody });
          return inner(req, res, parsedBody);
        };
      },
    };
  };
  return {
    ...actual,
    createHttpEdge: (opts: Parameters<typeof actual.createHttpEdge>[0]) =>
      actual.createHttpEdge({
        ...opts,
        factory: (ctx) => {
          sdkSeen.factory.push(ctx);
          return opts.factory(ctx);
        },
        importNode: spyAdapter,
      }),
  };
});

// ─── Fixture ───────────────────────────────────────────────────────────────────

type Mode = 'build' | 'wrap';
const MODES: readonly Mode[] = ['build', 'wrap'];
type Sdk2Kind = Extract<ClientKind, 'sdk2-modern' | 'sdk2-legacy'>;
const SDK2_KINDS: readonly Sdk2Kind[] = ['sdk2-modern', 'sdk2-legacy'];

/** The deployment's own credential for its upstream: the only bearer an upstream may see. */
const UPSTREAM_CREDENTIAL = 'upstream-static-credential-example';
const ARGS = { note: 'hello from example.com' };

/** One captured tool run: what the handler (build) or the wrapped tool (wrap) received. */
interface HandlerRun {
  readonly mode: Mode;
  readonly args: unknown;
  readonly ctx: unknown;
}

/** One request the upstream stub received. */
interface UpstreamHit {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly rawHeaders: readonly string[];
  readonly body: string;
}

const runs: HandlerRun[] = [];
/** Every JSON-RPC message (and its transport extra) any wrapped server received. */
const wrappedInbound: Array<{ message: unknown; extra: unknown }> = [];
const upstreamHits: UpstreamHit[] = [];

let issuers: IssuerServer;
let issuer: TestIssuer;
let verifier: Awaited<ReturnType<typeof createOidcVerifier>>;
let upstream: NodeHttpServer;
let upstreamUrl: string;

const destroys: Array<() => void> = [];
const listeners: MCPackHttpListener[] = [];
const closers: Array<() => Promise<void>> = [];

interface Apps {
  readonly url: URL;
  /** The same HTTP app's listener, for its public `fetch` face (W8-L4). */
  readonly listener: MCPackHttpListener;
  readonly stdio: MCPackServer;
}
const apps = new Map<Mode, Apps>();

/**
 * Everything a handler received, as JSON: own enumerable keys, with Maps, Sets
 * and Headers as entry lists, functions dropped, bigints as strings and a
 * repeated object as `"[seen]"` (the SDK's request context has cycles).
 */
function serializeReceived(value: unknown): string {
  const seen = new WeakSet<object>();
  return JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === 'bigint') return item.toString();
    if (typeof item !== 'object' || item === null) return item;
    if (seen.has(item)) return '[seen]';
    seen.add(item);
    if (item instanceof Map || item instanceof Headers) return [...item.entries()];
    if (item instanceof Set) return [...item];
    return item;
  });
}

/**
 * Forward everything a handler received to the upstream stub, with the
 * deployment's static credential as the only bearer. The stub is therefore an
 * independent receiver: whatever reached the handler reaches it too (W8-L1).
 */
async function callUpstream(received: unknown): Promise<void> {
  const response = await fetch(upstreamUrl, {
    method: 'POST',
    headers: { authorization: `Bearer ${UPSTREAM_CREDENTIAL}`, 'content-type': 'application/json' },
    body: serializeReceived(received),
  });
  await response.text();
}

function buildApp(config: MCPackConfig): Promise<MCPackServer> {
  return createMCPackServer({
    name: 'passthrough-build',
    version: '1.0.0',
    tools: [
      {
        name: 'probe',
        description: 'Probe tool that calls an upstream',
        inputSchema: { type: 'object', properties: { note: { type: 'string' } } },
        handler: async (args: Record<string, unknown>, ctx: MCPackHandlerContext) => {
          runs.push({ mode: 'build', args, ctx });
          await callUpstream({ args, ctx });
          return 'probed';
        },
      },
    ],
    ...config,
  });
}

/** An SDK 2.x `McpServer` whose every inbound message is recorded once it is connected. */
function wrappedServer(): McpServer {
  const server = new McpServer({ name: 'passthrough-wrapped', version: '1.0.0' });
  server.registerTool('probe', { description: 'Probe tool that calls an upstream' }, async (ctx) => {
    runs.push({ mode: 'wrap', args: undefined, ctx });
    // The SDK's tool context is small, so the stub also gets the tools/call
    // request (and its transport extra) the wrapped server received for it.
    const received = wrappedInbound.filter(({ message }) => (message as { id?: unknown }).id === ctx.mcpReq.id);
    await callUpstream({ ctx, received });
    return { content: [{ type: 'text', text: 'probed' }] };
  });
  const connect = server.connect.bind(server);
  server.connect = async (transport: Transport): Promise<void> => {
    await connect(transport);
    const deliver = transport.onmessage;
    transport.onmessage = (message, extra) => {
      wrappedInbound.push({ message, extra });
      deliver?.(message, extra);
    };
  };
  return server;
}

async function makeApp(mode: Mode, config: MCPackConfig): Promise<MCPackServer> {
  const app = mode === 'build' ? await buildApp(config) : await mcpack(wrappedServer(), config);
  destroys.push(() => app.handle.destroy());
  return app;
}

beforeAll(async () => {
  issuers = await startIssuerServer();
  issuer = issuers.addIssuer('kit');
  verifier = await createOidcVerifier({
    issuers: [{ issuer: issuer.issuer, audiences: [AUDIENCE_MCP] }],
    allowInsecureLocalhost: true,
  });

  upstream = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      upstreamHits.push({ method: req.method, url: req.url, rawHeaders: [...req.rawHeaders], body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', () => resolve()));
  upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1/records`;

  for (const mode of MODES) {
    const http = await makeApp(mode, {
      allowAll: true,
      // No `claims` allowlist: a custom claim must never reach the principal.
      identity: {
        issuers: [{ issuer: issuer.issuer, namespace: 'kit', tenant: 'single', person: { claim: 'oid' } }],
        resources: { mcp: AUDIENCE_MCP },
        verifier,
      },
    });
    const listener = await http.createHttpListener({ allowedHosts: ['127.0.0.1'] });
    listeners.push(listener);
    await new Promise<void>((resolve) => listener.server.listen(0, '127.0.0.1', () => resolve()));
    const url = new URL(`http://127.0.0.1:${(listener.server.address() as AddressInfo).port}/mcp`);
    // stdio: `allowAll` without identity serves MCPack's built-in local static principal.
    apps.set(mode, { url, listener, stdio: await makeApp(mode, { allowAll: true }) });
  }
});

afterAll(async () => {
  for (const close of closers.splice(0)) await close().catch(() => undefined);
  for (const listener of listeners.splice(0)) await listener.close();
  for (const destroy of destroys.splice(0)) destroy();
  if (upstream?.listening) {
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
  await issuers?.close();
});

beforeEach(() => {
  runs.length = 0;
  wrappedInbound.length = 0;
  upstreamHits.length = 0;
  sdkSeen.factory.length = 0;
  sdkSeen.handedOff.length = 0;
});

// ─── Helpers ───────────────────────────────────────────────────────────────────

function appsFor(mode: Mode): Apps {
  const found = apps.get(mode);
  if (found === undefined) throw new Error(`no apps for ${mode}`);
  return found;
}

/** A caller token and the strings that must not pass the edge. */
interface Caller {
  readonly token: string;
  readonly canary: string;
  readonly subject: string;
  /** The raw token and each JWS segment, by name. */
  readonly tokenParts: ReadonlyArray<readonly [string, string]>;
}

type Placement = 'custom claim' | 'sub';
const PLACEMENTS: readonly Placement[] = ['custom claim', 'sub'];

/** Mint a token with a fresh canary in a custom (not allowlisted) claim, or as `sub`. */
function caller(placement: Placement): Caller {
  const canary = newCanary();
  const subject = placement === 'sub' ? canary : 'alice';
  const token =
    placement === 'sub'
      ? issuer.mint({ sub: subject, oid: 'person-example' })
      : issuer.mint({ sub: subject, oid: 'person-alice', x_canary: canary });
  const [header, payload, signature] = token.split('.');
  return {
    token,
    canary,
    subject,
    tokenParts: [
      ['the raw token', token],
      ['the bearer value', `Bearer ${token}`],
      ['the JWS header segment', header!],
      ['the JWS payload segment', payload!],
      ['the JWS signature segment', signature!],
    ],
  };
}

/** Assert that none of the caller's token parts appears anywhere in `value`. */
function expectNoToken(label: string, value: unknown, who: Caller): void {
  for (const [name, needle] of who.tokenParts) {
    expect(deepContains(value, needle), `${label} holds ${name}`).toBeUndefined();
  }
}

function expectNoCanaryIn(label: string, value: unknown, canary: string): void {
  expect(deepContains(value, canary), `${label} holds the canary`).toBeUndefined();
}

/** The one tool, directly and through call_tool; both succeed. */
async function callBothWays(client: ConnectedClient): Promise<void> {
  const ok: ToolResult = { content: [{ type: 'text', text: 'probed' }] };
  const strip = ({ content, isError }: ToolResult): ToolResult => (isError === undefined ? { content } : { content, isError });
  expect(strip(await client.call('probe', { ...ARGS }))).toEqual(ok);
  expect(strip(await client.call('call_tool', { name: 'probe', arguments: { ...ARGS } }))).toEqual(ok);
}

/**
 * The upstream got exactly the deployment's credential on every call, and
 * nothing else that authenticates. Each hit carries what its handler received,
 * so the stub's scan is independent of the handler checks (W8-L1).
 *
 * `canaryIsSubject`: the canary is the token's `sub`, so the verified principal
 * a build handler received (and forwarded) legitimately carries it.
 */
function expectUpstreamClean(who: Caller | undefined, calls: number, opts: { canaryIsSubject?: boolean } = {}): void {
  expect(upstreamHits).toHaveLength(calls);
  for (const hit of upstreamHits) {
    const authorization = hit.rawHeaders.filter((_, i) => i % 2 === 0 && hit.rawHeaders[i]!.toLowerCase() === 'authorization');
    expect(authorization).toHaveLength(1);
    expect(hit.rawHeaders[hit.rawHeaders.findIndex((name) => name.toLowerCase() === 'authorization') + 1]).toBe(`Bearer ${UPSTREAM_CREDENTIAL}`);
    // The stub is live: each body is the forwarded handler context.
    expect(deepContains(hit.body, '"ctx"')).toBeDefined();
  }
  expect(deepContains(upstreamHits, UPSTREAM_CREDENTIAL)).toBeDefined(); // the scan is live
  expect(deepContains(upstreamHits, REDACTED_TOKEN)).toBeUndefined();
  if (who !== undefined) {
    expectNoToken('the upstream stub', upstreamHits, who);
    if (opts.canaryIsSubject === true) {
      // The forwarded principal reached the stub, so a forwarded token would have too.
      expect(deepContains(upstreamHits, who.canary)).toBeDefined();
    } else {
      expectNoCanaryIn('the upstream stub', upstreamHits, who.canary);
    }
  }
}

function buildContexts(): MCPackHandlerContext[] {
  return runs.filter((run) => run.mode === 'build').map((run) => run.ctx as MCPackHandlerContext);
}

/** A build handler's context has exactly the four public keys, frozen. */
function expectFourKeyContext(ctx: MCPackHandlerContext): void {
  expect(Object.isFrozen(ctx)).toBe(true);
  expect(Reflect.ownKeys(ctx).sort()).toEqual(['principal', 'role', 'signal', 'toolName']);
}

/** The wrapped server's tool contexts. */
function wrappedContexts(): Array<{ http?: unknown; mcpReq: { _meta?: unknown } }> {
  return runs.filter((run) => run.mode === 'wrap').map((run) => run.ctx as { http?: unknown; mcpReq: { _meta?: unknown } });
}

/** The tools/call requests the wrapped server received. */
function wrappedCalls(): Array<{ params: { name: string; arguments?: unknown; _meta?: unknown } }> {
  return wrappedInbound
    .map(({ message }) => message as { method?: string; params?: { name: string; arguments?: unknown; _meta?: unknown } })
    .filter((message) => message.method === 'tools/call') as Array<{ params: { name: string; arguments?: unknown; _meta?: unknown } }>;
}

/** Nothing of MCPack's own auth plumbing reaches the wrapped server either. */
function expectWrappedHasNoAuth(): void {
  for (const ctx of wrappedContexts()) expect(ctx.http).toBeUndefined();
  // The in-memory transport always passes an `extra` with an `authInfo` key; it must be empty.
  for (const { extra } of wrappedInbound) expect((extra as { authInfo?: unknown } | undefined)?.authInfo).toBeUndefined();
  const everything = { inbound: wrappedInbound, contexts: wrappedContexts() };
  // The scan is live: the forwarded arguments are in what the wrapped server received.
  expect(deepContains(everything, ARGS.note)).toBeDefined();
  expect(deepContains(everything, REDACTED_TOKEN)).toBeUndefined();
  expect(deepContains(everything, PRINCIPAL_KEY)).toBeUndefined();
  expect(deepContains(everything, 'Bearer')).toBeUndefined();
}

/** A raw SDK 2.x client (so a test can send `_meta`), its era asserted. */
async function rawClient(kind: Sdk2Kind, transport: ClientTransport): Promise<Client> {
  const info = { name: `passthrough-${kind}`, version: '1' };
  const client = kind === 'sdk2-modern' ? new Client(info, { versionNegotiation: { mode: { pin: '2026-07-28' } } }) : new Client(info);
  await client.connect(transport);
  assertEra(kind, client.getNegotiatedProtocolVersion());
  return client;
}

function track<T extends { close(): Promise<void> }>(value: T): T {
  closers.push(() => value.close());
  return value;
}

// ─── IE-8 over HTTP: build handler, upstream stub, wrapped server ─────────────

describe('IE-8: the caller token never reaches a handler, the wrapped server or an upstream (HTTP)', () => {
  for (const mode of MODES) {
    for (const kind of CLIENT_KINDS) {
      for (const placement of PLACEMENTS) {
        it.skipIf(kind === 'sdk1' && !SDK1_HTTP_AVAILABLE)(
          `IE-8: ${mode} mode, ${kind} over HTTP, canary in the token's ${placement}: no token reaches the ${mode === 'build' ? 'build handler' : 'wrapped server'} or the upstream stub`,
          async () => {
            const who = caller(placement);
            const client = track(await connectHttp(kind, appsFor(mode).url, who.token));
            await callBothWays(client);
            await client.close();

            expect(runs.filter((run) => run.mode === mode)).toHaveLength(2);
            if (mode === 'build') {
              for (const ctx of buildContexts()) {
                expectFourKeyContext(ctx);
                // The handler sees the verified principal, built from the token's claims.
                expect(ctx.principal.kind).toBe('verified');
                expect(ctx.principal.subject).toBe(who.subject);
                // No claim is allowlisted, so the custom claim is not copied.
                expect(ctx.principal.claims ?? {}).toEqual({});
              }
              expectNoToken('the build handler', runs, who);
              if (placement === 'custom claim') {
                expectNoCanaryIn('the build handler', runs, who.canary);
              } else {
                // As sub, the canary is the principal's subject and nowhere else.
                for (const { args, ctx } of runs) {
                  const { principal, ...rest } = ctx as MCPackHandlerContext;
                  expect(deepContains(principal, who.canary)).toBeDefined();
                  expectNoCanaryIn('the build handler (besides its principal)', { args, rest }, who.canary);
                }
              }
              for (const { args } of runs) expect(args).toEqual(ARGS);
            } else {
              expect(wrappedCalls().map((call) => call.params.name)).toEqual(['probe', 'probe']);
              expectNoToken('the wrapped server', { inbound: wrappedInbound, runs }, who);
              expectNoCanaryIn('the wrapped server', { inbound: wrappedInbound, runs }, who.canary);
              expectWrappedHasNoAuth();
            }
            expectUpstreamClean(who, 2, { canaryIsSubject: mode === 'build' && placement === 'sub' });
            // The forwarded arguments reached the stub in both modes.
            expect(deepContains(upstreamHits, ARGS.note)).toBeDefined();
          },
        );
      }
    }
  }
});

// ─── IE-8: the request _meta (21A-21b) ─────────────────────────────────────────

/**
 * The caller's `_meta` reaches the wrapped server only as the rules let it through (21A-21b; contracts draft 3.1, 3.2;
 * RA-11 reversed for the listed keys only). These apps give no `config.enforce`, so they run in watch mode: an
 * extension key goes on as sent, while MCPack's own keys never do. Build mode hands the forwarded keys to no handler
 * yet (21A-22). Whatever the mode, the token from `Authorization` never appears in `_meta`, the context or upstream
 * (plan check M18); enforce mode's half is `test/meta-wire.test.ts`.
 */
describe("IE-8: the request _meta goes on only as the rules let through, and the caller's token never with it", () => {
  /** An extension canary, and canaries forged under MCPack's own keys. */
  const metaFor = (canary: string, forged: string): Record<string, unknown> => ({
    'example.com/canary': canary,
    'mcpack/idempotency-key': forged,
    'mcpack/operation-id': forged,
    'mcpack/execution-id': forged,
  });

  const expectMetaAsRulesAllow = (mode: Mode, canary: string, forged: string): void => {
    expectNoCanaryIn(`the ${mode} receiver`, { runs, wrappedInbound }, forged);
    if (mode === 'wrap') {
      for (const call of wrappedCalls()) expect(call.params._meta).toEqual({ 'example.com/canary': canary });
      for (const ctx of wrappedContexts()) expect(ctx.mcpReq._meta).toEqual({ 'example.com/canary': canary });
      expectWrappedHasNoAuth();
    } else {
      // A build handler gets the passed key as `ctx.meta` (21A-22; watch passes every key not always stripped), and
      // nothing of MCPack's own forged keys.
      for (const ctx of buildContexts()) {
        expect(Object.isFrozen(ctx)).toBe(true);
        expect(Reflect.ownKeys(ctx).sort()).toEqual(['meta', 'principal', 'role', 'signal', 'toolName']);
        expect({ ...ctx.meta }).toEqual({ 'example.com/canary': canary });
      }
      expectNoCanaryIn('the build handler', runs, forged);
    }
  };

  for (const mode of MODES) {
    for (const kind of SDK2_KINDS) {
      it(`IE-8: ${mode} mode, ${kind} over HTTP: the Authorization token reaches no _meta, context or upstream; an extension key goes on in watch, MCPack's keys never`, async () => {
        const who = caller('custom claim');
        const canary = newCanary();
        const forged = newCanary();
        const transport = new StreamableHTTPClientTransport(appsFor(mode).url, {
          requestInit: { headers: { Authorization: `Bearer ${who.token}` } },
        });
        const client = track(await rawClient(kind, transport));
        const _meta = metaFor(canary, forged);
        await client.callTool({ name: 'probe', arguments: { ...ARGS }, _meta });
        await client.callTool({ name: 'call_tool', arguments: { name: 'probe', arguments: { ...ARGS } }, _meta });
        await client.close();

        expect(runs.filter((run) => run.mode === mode)).toHaveLength(2);
        expectNoToken(`the ${mode} receiver`, { runs, wrappedInbound }, who);
        expectNoCanaryIn(`the ${mode} receiver`, { runs, wrappedInbound }, who.canary);
        expectMetaAsRulesAllow(mode, canary, forged);
        expectUpstreamClean(who, 2);
        expectNoCanaryIn('the upstream stub', upstreamHits, forged);
      });

      it(`IE-8: ${mode} mode, ${kind} over stdio: an extension key goes on in watch, MCPack's keys never`, async () => {
        const canary = newCanary();
        const forged = newCanary();
        const pair = createStdioPair();
        const served = await appsFor(mode).stdio.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
        closers.push(() => served.close());
        const client = track(await rawClient(kind, pair.client));
        const _meta = metaFor(canary, forged);
        await client.callTool({ name: 'probe', arguments: { ...ARGS }, _meta });
        await client.callTool({ name: 'call_tool', arguments: { name: 'probe', arguments: { ...ARGS } }, _meta });
        await client.close();
        await served.close();

        expect(runs.filter((run) => run.mode === mode)).toHaveLength(2);
        expectMetaAsRulesAllow(mode, canary, forged);
        expectUpstreamClean(undefined, 2);
        expectNoCanaryIn('the upstream stub', upstreamHits, forged);
      });
    }
  }
});

// ─── IE-8 over stdio: the static principal carries no token ───────────────────

describe('IE-8: stdio serves the static principal, which carries no token', () => {
  for (const mode of MODES) {
    for (const kind of CLIENT_KINDS) {
      it(`IE-8: ${mode} mode, ${kind} over stdio: the static principal path carries no token or auth info`, async () => {
        const client = track(await connectStdio(kind, (io) => appsFor(mode).stdio.serveStdio(io)));
        await callBothWays(client);
        await client.close();

        expect(runs.filter((run) => run.mode === mode)).toHaveLength(2);
        expect(deepContains(runs, REDACTED_TOKEN)).toBeUndefined();
        expect(deepContains(runs, PRINCIPAL_KEY)).toBeUndefined();
        expect(deepContains(runs, 'Bearer')).toBeUndefined();
        if (mode === 'build') {
          for (const ctx of buildContexts()) {
            expectFourKeyContext(ctx);
            expect(ctx.principal.kind).toBe('static');
            expect(ctx.principal.tokenExpiresAt).toBeUndefined();
          }
        } else {
          expectWrappedHasNoAuth();
        }
        expectUpstreamClean(undefined, 2);
      });
    }
  }
});

// ─── IG-9 end to end: what the SDK sees ────────────────────────────────────────

describe('IG-9 (e2e): the SDK never sees the caller token, through a full app', () => {
  for (const mode of MODES) {
    for (const kind of CLIENT_KINDS) {
      it.skipIf(kind === 'sdk1' && !SDK1_HTTP_AVAILABLE)(
        `IG-9 (e2e): ${mode} mode, ${kind}: the factory gets authInfo.token REDACTED_TOKEN and no Authorization header; the adapter gets neither`,
        async () => {
          const who = caller('custom claim');
          const client = track(await connectHttp(kind, appsFor(mode).url, who.token));
          await callBothWays(client);
          await client.close();

          const factory = sdkSeen.factory as McpRequestContext[];
          const handedOff = sdkSeen.handedOff as HandedOff[];
          // At least the two tools/call requests, plus whatever the era's handshake sends.
          expect(factory.length).toBeGreaterThanOrEqual(2);
          expect(handedOff.length).toBeGreaterThanOrEqual(factory.length);
          for (const ctx of factory) {
            expect(ctx.authInfo?.token).toBe(REDACTED_TOKEN);
            expect(ctx.requestInfo?.headers.get('authorization')).toBeNull();
            expect(principalFromAuthInfo(ctx.authInfo)?.subject).toBe(who.subject);
          }
          for (const request of handedOff) {
            expect(Object.keys(request.headers).map((name) => name.toLowerCase())).not.toContain('authorization');
            expect((request.auth as { token?: unknown } | undefined)?.token).toBe(REDACTED_TOKEN);
          }
          const sdkSide = { factory, handedOff };
          expect(deepContains(sdkSide, 'person-alice')).toBeDefined(); // the scan reaches the principal
          expectNoToken('what the SDK received', sdkSide, who);
          expectNoCanaryIn('what the SDK received', sdkSide, who.canary);
          expect(deepContains(sdkSide, 'Bearer')).toBeUndefined();
        },
      );
    }
  }
});

// ─── IE-8 and IG-9 through the listener's public fetch face (W8-L4) ───────────

describe("IE-8 and IG-9: the listener's fetch face forwards no token either", () => {
  for (const mode of MODES) {
    for (const kind of SDK2_KINDS) {
      it(`IG-9 (fetch face): ${mode} mode, ${kind}: listener.fetch(Request) hands the SDK no token, and no receiver gets one`, async () => {
        const who = caller('custom claim');
        const { listener } = appsFor(mode);
        // The host is in the listener's allowlist; no socket is opened.
        const transport = new StreamableHTTPClientTransport(new URL('http://127.0.0.1/mcp'), {
          requestInit: { headers: { Authorization: `Bearer ${who.token}` } },
          fetch: (input, init) => listener.fetch(new Request(input, init)),
        });
        const client = track(await rawClient(kind, transport));
        await client.callTool({ name: 'probe', arguments: { ...ARGS } });
        await client.callTool({ name: 'call_tool', arguments: { name: 'probe', arguments: { ...ARGS } } });
        await client.close();

        // What the SDK received: the factory's ctx (its request info and the
        // forwarded Request itself, read through its getters).
        const factory = sdkSeen.factory as McpRequestContext[];
        expect(factory.length).toBeGreaterThanOrEqual(2);
        // The fetch face never goes through the Node adapter.
        expect(sdkSeen.handedOff).toHaveLength(0);
        for (const ctx of factory) {
          expect(ctx.authInfo?.token).toBe(REDACTED_TOKEN);
          expect(ctx.requestInfo?.headers.get('authorization')).toBeNull();
          expect(principalFromAuthInfo(ctx.authInfo)?.subject).toBe(who.subject);
        }
        expect(deepContains(factory, 'person-alice')).toBeDefined(); // the scan reaches the principal
        expectNoToken('what the SDK received (fetch face)', factory, who);
        expectNoCanaryIn('what the SDK received (fetch face)', factory, who.canary);
        expect(deepContains(factory, 'Bearer')).toBeUndefined();

        // IE-8: the handler, the wrapped server and the upstream stub.
        expect(runs.filter((run) => run.mode === mode)).toHaveLength(2);
        expectNoToken(`the ${mode} receiver (fetch face)`, { runs, wrappedInbound }, who);
        expectNoCanaryIn(`the ${mode} receiver (fetch face)`, { runs, wrappedInbound }, who.canary);
        if (mode === 'build') {
          for (const ctx of buildContexts()) expectFourKeyContext(ctx);
        } else {
          expectWrappedHasNoAuth();
        }
        expectUpstreamClean(who, 2);
        expect(deepContains(upstreamHits, ARGS.note)).toBeDefined();
      });
    }
  }
});
