/**
 * Roadmap success criterion 2 over real loopback HTTP (plan 17-16): MCPack's
 * own endpoint, the OIDC adapter and the test identity kit's issuers. Every
 * token is minted per run from in-memory keys; none is recorded.
 *
 * - IV-14: every forged or misdirected token gets 401 with the invalid_token
 *   challenge naming the resource metadata URL (SC2 refusals, RT-19, FU-18, FU-19).
 * - IA-2: a token for the approver endpoint is refused at the agent endpoint.
 * - Key rotation and delegation are accepted; a refreshed token keeps the same
 *   quota key and person key (R-8, TM-04).
 * - IE-3: every HTTP request needs a token, in both protocol eras, and no
 *   session ID is ever minted (R-21, TM-58).
 *
 * The verifier's clock is injected and only ever moves forward, and every token
 * is minted at that clock, so advancing it (for the key cache's maximum age)
 * never makes an unrelated token look expired. It is monotonic
 * (`performance.timeOrigin + performance.now()`), never the wall clock: on
 * WSL2 the wall clock steps back about 2.6 s every 32 s, which once let IV-14's
 * retired key through a 1 s margin (fix/19-iv14).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createOidcVerifier } from '../packages/mcpack-oidc/src/index.js';
import { createBuildBackend } from '../src/backend.js';
import { createMCPackServer } from '../src/index.js';
import { servingSurface, startAssembled } from '../src/serve.js';
import type { MCPackApproverListener, MCPackHttpListener } from '../src/types.js';
import { AUDIENCE_APPROVER, AUDIENCE_MCP, actChain, startIssuerServer } from './support/identity-kit.js';
import type { IssuerServer, MintOptions, TestIssuer } from './support/identity-kit.js';
import { assembleEnforcing } from './support/enforce.js';

// ─── Setup ─────────────────────────────────────────────────────────────────────

/** How far the verifier's clock runs ahead of the monotonic clock. Only ever increased. */
let clockOffsetMs = 0;
const verifierNow = (): number => performance.timeOrigin + performance.now() + clockOffsetMs;
const MAX_KEY_AGE_MS = 600_000;

let issuers: IssuerServer;
let a: TestIssuer;
let b: TestIssuer;
let stranger: TestIssuer;
let listener: MCPackHttpListener;
let url: URL;
/** The approver endpoint, on a Unix socket in a temp directory (draft §7's refusals reach it too). */
let approver: MCPackApproverListener;
let approverHandle: { destroy(): Promise<void> } | undefined;
let socketDir: string;
const clients: Client[] = [];

interface WhoAmI {
  issuer: string;
  subject: string;
  clientId?: string;
  tenant?: string;
  quotaKey: string;
  userKey: string;
  delegation: Array<{ subject: string; issuer?: string }>;
}

beforeAll(async () => {
  issuers = await startIssuerServer();
  a = issuers.addIssuer('a');
  b = issuers.addIssuer('b', { alg: 'RS256' });
  // Served by the same kit server, but not trusted by MCPack or the verifier.
  stranger = issuers.addIssuer('stranger');
  const both = [AUDIENCE_MCP, AUDIENCE_APPROVER];
  const verifier = await createOidcVerifier({
    issuers: [
      { issuer: a.issuer, audiences: both },
      { issuer: b.issuer, audiences: both },
    ],
    allowInsecureLocalhost: true,
    maxKeyAgeMs: MAX_KEY_AGE_MS,
    now: verifierNow,
  });
  const server = await createMCPackServer({
    name: 'identity-http',
    version: '1.0.0',
    tools: [
      {
        name: 'whoami',
        description: 'Returns what the caller principal carries',
        inputSchema: { type: 'object', properties: {} },
        handler: (_args, ctx) => {
          const p = ctx.principal;
          const who: WhoAmI = {
            issuer: p.issuer,
            subject: p.subject,
            ...(p.clientId === undefined ? {} : { clientId: p.clientId }),
            ...(p.tenant === undefined ? {} : { tenant: p.tenant }),
            quotaKey: p.quotaKey,
            userKey: p.userKey,
            delegation: p.delegation.map((hop) => ({ ...hop })),
          };
          return JSON.stringify(who);
        },
      },
    ],
    roles: { caller: { tools: ['whoami'] } },
    roleMapping: [
      { when: { issuer: a.issuer }, role: 'caller' },
      { when: { issuer: b.issuer }, role: 'caller' },
    ],
    identity: {
      issuers: [
        { issuer: a.issuer, namespace: 'a', tenant: 'single', person: { claim: 'oid' } },
        { issuer: b.issuer, namespace: 'b', tenant: { claim: 'tid' }, person: { claim: 'oid' } },
      ],
      resources: { mcp: AUDIENCE_MCP, approver: AUDIENCE_APPROVER },
      verifier,
    },
  });
  listener = await server.createHttpListener({ allowedHosts: ['127.0.0.1'] });
  await new Promise<void>((resolve) => listener.server.listen(0, '127.0.0.1', () => resolve()));
  url = new URL(`http://127.0.0.1:${(listener.server.address() as AddressInfo).port}/mcp`);
  socketDir = await mkdtemp(join(tmpdir(), 'mcpack-idh-'));
  // 21A-20: a watch copy's approver listener never listens, so the approver endpoint is an enforcing copy's (through the
  // seam), with the same issuers, verifier and audiences.
  const enforcing = servingSurface(
    await startAssembled(
      assembleEnforcing(
        {
          roles: { caller: { tools: ['whoami'] } },
          roleMapping: [
            { when: { issuer: a.issuer }, role: 'caller' },
            { when: { issuer: b.issuer }, role: 'caller' },
          ],
          identity: {
            issuers: [
              { issuer: a.issuer, namespace: 'a', tenant: 'single', person: { claim: 'oid' } },
              { issuer: b.issuer, namespace: 'b', tenant: { claim: 'tid' }, person: { claim: 'oid' } },
            ],
            resources: { mcp: AUDIENCE_MCP, approver: AUDIENCE_APPROVER },
            verifier,
          },
        },
        {
          ...createBuildBackend([{ name: 'whoami', inputSchema: { type: 'object', properties: {} }, handler: () => 'ok' }]),
          serverInfo: { name: 'identity-http-approver', version: '1.0.0' },
        },
      ),
    ),
  );
  approverHandle = enforcing.handle;
  approver = await enforcing.createApproverListener({ socketPath: join(socketDir, 'approver.sock') });
});

afterAll(async () => {
  for (const client of clients) await client.close().catch(() => undefined);
  await approver?.close();
  await approverHandle?.destroy();
  if (socketDir !== undefined) await rm(socketDir, { recursive: true, force: true });
  await listener?.close();
  await issuers?.close();
});

// ─── Helpers ───────────────────────────────────────────────────────────────────

/** A token from `issuer`, minted at the verifier's clock. */
function mint(issuer: TestIssuer, claims: Record<string, unknown> = {}, opts: MintOptions = {}): string {
  return issuer.mint(claims, { nowSeconds: Math.floor(verifierNow() / 1000), ...opts });
}

function forge(issuer: TestIssuer, kind: Parameters<TestIssuer['forge']>[0], claims: Record<string, unknown> = {}): string {
  return issuer.forge(kind, claims, { nowSeconds: Math.floor(verifierNow() / 1000) });
}

const CALL = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: {} } };

/** A raw POST to the endpoint; `token` undefined sends no Authorization header. */
async function post(token: string | undefined, message: unknown = CALL): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(message),
  });
}

/** IV-14: 401 with `Bearer`, `error="invalid_token"` and the metadata URL, and nothing served. */
async function expectChallenge(token: string | undefined, message: unknown = CALL): Promise<void> {
  const response = await post(token, message);
  expect(response.status).toBe(401);
  const challenge = response.headers.get('www-authenticate') ?? '';
  expect(challenge).toMatch(/^Bearer /);
  expect(challenge).toContain('error="invalid_token"');
  expect(challenge).toContain(`resource_metadata="${listener.resourceMetadataUrl}"`);
  expect(response.headers.get('mcp-session-id')).toBeNull();
  await response.text();
}

/** Calls `whoami` through an SDK 2.x client carrying `token`; records every response's Mcp-Session-Id. */
async function whoami(token: string, opts: { era?: 'modern' | 'legacy'; sessionIds?: Array<string | null> } = {}): Promise<WhoAmI> {
  const client =
    opts.era === 'legacy'
      ? new Client({ name: 'identity-http-legacy', version: '1.0.0' })
      : new Client({ name: 'identity-http', version: '1.0.0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
  clients.push(client);
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      opts.sessionIds?.push(response.headers.get('mcp-session-id'));
      return response;
    },
  });
  await client.connect(transport);
  const result = await client.callTool({ name: 'whoami', arguments: {} });
  await client.close();
  const text = (result.content as Array<{ type: string; text: string }>)[0]?.text;
  if (result.isError || text === undefined) throw new Error(`whoami was refused: ${JSON.stringify(result)}`);
  return JSON.parse(text) as WhoAmI;
}

/** GET /v0/holds at the approver endpoint with `token`. */
function approverGet(token: string): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { socketPath: join(socketDir, 'approver.sock'), method: 'GET', path: '/v0/holds', headers: { authorization: `Bearer ${token}` }, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

// ─── IV-14: refusals over HTTP ─────────────────────────────────────────────────

describe('SC2: forged and misdirected tokens get 401 with the challenge (IV-14)', () => {
  it('SC2: IV-14: the baseline token for each issuer is accepted', async () => {
    expect(await whoami(mint(a))).toMatchObject({ issuer: a.issuer, subject: 'user-1', tenant: 'a' });
    expect(await whoami(mint(b))).toMatchObject({ issuer: b.issuer, subject: 'user-1', tenant: 'b/tenant-1' });
  });

  it('SC2: IV-14: a request without a token gets the challenge', async () => {
    await expectChallenge(undefined);
  });

  it('SC2: IV-14: a wrong audience', async () => {
    await expectChallenge(mint(a, {}, { aud: 'https://other.test.invalid/mcp' }));
  });

  it('SC2: IV-14: a token naming two audiences, both of them trusted (RT-19)', async () => {
    await expectChallenge(mint(a, {}, { aud: [AUDIENCE_MCP, AUDIENCE_APPROVER] }));
    await expectChallenge(mint(a, {}, { aud: [AUDIENCE_MCP, AUDIENCE_MCP] }));
  });

  it('SC2: IV-14: an expired token', async () => {
    await expectChallenge(mint(a, {}, { ttlSeconds: -600 }));
  });

  it('SC2: IV-14: alg none', async () => {
    await expectChallenge(forge(a, 'alg-none'));
  });

  it('SC2: IV-14: HMAC key confusion (HS256 keyed with the public key)', async () => {
    await expectChallenge(forge(a, 'hs256-public-key'));
    await expectChallenge(forge(b, 'hs256-public-key'));
  });

  it('SC2: IV-14: another issuer (served by the same kit server, not trusted)', async () => {
    await expectChallenge(mint(stranger));
  });

  it('SC2: IV-14: a string nbf is refused, never skipped (FU-19)', async () => {
    await expectChallenge(mint(a, {}, { nbf: String(Math.floor(verifierNow() / 1000) - 10) }));
  });

  it('SC2: IV-14: a non-URL aud is refused cleanly, never a 500 (FU-19)', async () => {
    await expectChallenge(mint(a, {}, { aud: 'not a url' }));
    await expectChallenge(mint(a, {}, { aud: ['not a url'] }));
  });

  it('SC2: IV-14: a delegation chain of 9 hops (FU-18)', async () => {
    await expectChallenge(mint(a, { act: actChain(9) }));
  });

  it('SC2: IV-14: a delegation hop subject over 256 bytes (FU-18)', async () => {
    await expectChallenge(mint(a, { act: actChain(2, { subjectBytes: 257 }) }));
  });

  it('SC2: IV-14: a non-string sub is refused, never coerced (FU-18)', async () => {
    await expectChallenge(mint(a, { sub: 42 }));
  });

  it('SC2: IV-14: a missing person claim (oid)', async () => {
    await expectChallenge(mint(a, {}, { omit: ['oid'] }));
    await expectChallenge(mint(b, {}, { omit: ['oid'] }));
  });

  it('SC2: IV-14: an empty or missing tenant claim for the tenant-naming issuer (FU-18)', async () => {
    await expectChallenge(mint(b, { tid: '' }));
    await expectChallenge(mint(b, {}, { omit: ['tid'] }));
  });

  it('SC2: IA-2: an approver-audience token is refused at the agent endpoint', async () => {
    await expectChallenge(mint(a, {}, { aud: AUDIENCE_APPROVER }));
  });

  it('SC2: IV-14: a retired key is refused once the key cache passes its maximum age', async () => {
    const old = a.activeKid;
    // Minted before the key is retired (retire forgets the private half), and accepted now.
    const signedWithOld = mint(a, {}, { kid: old, ttlSeconds: 3_600 });
    expect(await whoami(signedWithOld)).toMatchObject({ issuer: a.issuer });
    a.rotate();
    a.retire(old);
    // Within the maximum age the cached key still verifies; past it, the cache refreshes and the key is gone.
    clockOffsetMs += MAX_KEY_AGE_MS + 1_000;
    await expectChallenge(signedWithOld);
    expect(await whoami(mint(a))).toMatchObject({ issuer: a.issuer });
  });
});

// ─── Acceptance over HTTP ──────────────────────────────────────────────────────

describe('SC2: rotation, delegation and refreshed tokens are accepted', () => {
  it('SC2: a token signed with a rotated-in key is accepted once the cache may refetch', async () => {
    const rotated = b.rotate();
    // The verifier refetches an unknown kid at most once per 30 s interval.
    clockOffsetMs += 31_000;
    const who = await whoami(mint(b, {}, { kid: rotated }));
    expect(who).toMatchObject({ issuer: b.issuer, subject: 'user-1' });
  });

  it('SC2: an 8-hop delegation chain is accepted, nearest actor first, issuer-less hops kept issuer-less', async () => {
    const who = await whoami(mint(a, { act: actChain(8, { issuerless: [3] }) }));
    expect(who.delegation).toHaveLength(8);
    expect(who.delegation.map((hop) => hop.subject)).toEqual(Array.from({ length: 8 }, (_, i) => `agent-${i + 1}`));
    expect(Object.hasOwn(who.delegation[3]!, 'issuer')).toBe(false);
    expect(who.delegation[0]!.issuer).toBe('https://issuer.test.invalid');
  });

  it('SC2: a refreshed token (new jti, iat and exp) keeps the quota key and the person key (R-8, TM-04)', async () => {
    const first = await whoami(mint(b, { sub: 'user-9', oid: 'person-9', client_id: 'agent-x' }, { ttlSeconds: 120 }));
    clockOffsetMs += 5_000;
    const refreshed = await whoami(mint(b, { sub: 'user-9', oid: 'person-9', client_id: 'agent-x' }, { ttlSeconds: 900 }));
    expect(refreshed.quotaKey).toBe(first.quotaKey);
    expect(refreshed.userKey).toBe(first.userKey);
    // Another client of the same person: same person key, its own quota key.
    const otherClient = await whoami(mint(b, { sub: 'user-9', oid: 'person-9', client_id: 'agent-y' }));
    expect(otherClient.userKey).toBe(first.userKey);
    expect(otherClient.quotaKey).not.toBe(first.quotaKey);
  });
});

// ─── IE-3: a token on every request, both eras ─────────────────────────────────

describe('IE-3: every HTTP request needs a token, in both protocol eras', () => {
  const MESSAGES = [
    [
      'initialize',
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'no-token', version: '1' } },
      },
    ],
    ['notifications/initialized', { jsonrpc: '2.0', method: 'notifications/initialized' }],
    ['server/discover', { jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} }],
    ['tools/list', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }],
  ] as const;

  it.each(MESSAGES)('IE-3: %s without a token gets 401 with the challenge', async (_method, message) => {
    await expectChallenge(undefined, message);
  });

  it('IE-3: initialize with a valid token is served, and no Mcp-Session-Id is minted', async () => {
    const response = await post(mint(a), MESSAGES[0][1]);
    expect(response.status).toBe(200);
    expect(response.headers.get('mcp-session-id')).toBeNull();
    await response.text();
  });

  it.each([
    ['a 2025-era SDK 2.x client', 'legacy'],
    ['a 2026-07-28 SDK 2.x client', 'modern'],
  ] as const)('IE-3: %s with a valid token works, and no response carries an Mcp-Session-Id', async (_label, era) => {
    const sessionIds: Array<string | null> = [];
    const who = await whoami(mint(a, { sub: `user-${era}` }), { era, sessionIds });
    expect(who.subject).toBe(`user-${era}`);
    expect(sessionIds.length).toBeGreaterThan(0);
    expect(sessionIds.every((id) => id === null)).toBe(true);
  });
});

// ─── The protected resource metadata document ──────────────────────────────────

describe('SC2: the protected resource metadata document', () => {
  it('SC2: it is served without a token and lists the resource and both trusted issuers', async () => {
    const path = new URL(listener.resourceMetadataUrl).pathname;
    const response = await fetch(new URL(path, url));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(await response.json()).toMatchObject({
      resource: AUDIENCE_MCP,
      authorization_servers: [a.issuer, b.issuer],
      bearer_methods_supported: ['header'],
    });
  });
});

// ─── Draft §7: the identity limits at both endpoints (20-07a) ──────────────────

describe('§7: a token whose principal is over the scope limits gets 401 invalid_token at both endpoints', () => {
  const numbered = (n: number): string[] => Array.from({ length: n }, (_, i) => `s${i}`);
  /** 20 scopes whose JSON is exactly `bytes` long. */
  const jsonOf = (bytes: number): string[] => {
    const head = Array.from({ length: 19 }, () => 'x'.repeat(200));
    return [...head, 'y'.repeat(bytes - Buffer.byteLength(JSON.stringify([...head, '']), 'utf8'))];
  };
  const OVER = [numbered(129), ['mcp', `${'a'.repeat(255)}\u00e9`], jsonOf(4097)];
  const AT = [numbered(128), ['mcp', `${'a'.repeat(254)}\u00e9`], jsonOf(4096)];

  const lineFor = (issuer: string): string =>
    `MCPack: a token from issuer "${issuer}" was refused: its principal is over MCPack's identity limits ` +
    '(PERSISTED_LIMITS; most often its scopes: more than 128 scopes, a scope over 256 bytes, or more than 4,096 bytes of scopes as JSON; ' +
    "or a long issuer URL, with which the token's tenant, subject and client ID take quotaKey over 2,048 bytes). " +
    "Check what this issuer puts in access tokens for this server's audiences (the MCP endpoint and the approver endpoint).";

  it('129 scopes, a 257-byte scope or 4,097 bytes of scopes are refused at the MCP and the approver endpoint; at the limits both serve; one line per issuer', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      for (const issuer of [a, b]) {
        for (const scopes of AT) {
          expect(await whoami(mint(issuer, { scope: scopes.join(' ') }))).toMatchObject({ issuer: issuer.issuer });
          expect((await approverGet(mint(issuer, { scope: scopes.join(' ') }, { aud: AUDIENCE_APPROVER }))).status).toBe(200);
        }
        for (const scopes of OVER) {
          await expectChallenge(mint(issuer, { scope: scopes.join(' ') }));
          const refused = await approverGet(mint(issuer, { scope: scopes.join(' ') }, { aud: AUDIENCE_APPROVER }));
          expect(refused.status).toBe(401);
          expect(refused.headers['www-authenticate']).toBe('Bearer error="invalid_token", error_description="The access token is invalid."');
          expect(JSON.parse(refused.body)).toEqual({ error: 'invalid_token' });
        }
      }
      expect(warn.mock.calls.map((call) => call[0])).toEqual([lineFor(a.issuer), lineFor(b.issuer)]);
    } finally {
      warn.mockRestore();
    }
  });
});
