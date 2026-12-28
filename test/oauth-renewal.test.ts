/**
 * The local test authorization server (plan 17-16, task 2) and the FU-02
 * precursor: an SDK 2.x client with an OAuth provider signs in once against
 * the local authorization server, its access token expires, it refreshes
 * without a second authorize, and the next call succeeds (16-THRESHOLDS.md
 * §2.4), against Phase 17's own HTTP endpoint (D-17-30).
 *
 * Everything runs in this process. Token expiry uses a clock injected into
 * both the authorization server and the verifier, so there is no wall-clock
 * wait. Tokens are generated per run; none is recorded.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { OAuthClientProvider } from '@modelcontextprotocol/client';
import { createOidcVerifier } from '../packages/mcpack-oidc/src/index.js';
import { createMCPackServer } from '../src/index.js';
import { startLocalAuthServer } from './harness/local-as-server.js';
import type { LocalAuthServer, LocalAuthServerOptions } from './harness/local-as-server.js';
import { decodeJwt } from './support/identity-kit.js';

/** FU-02 signs in and renews over real HTTP: the default 5 s was too short on a slow runner. */
const SLOW_TEST_TIMEOUT = 30_000;

const cleanups: Array<() => Promise<unknown> | unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const REDIRECT = 'http://127.0.0.1:65530/callback';
const AUDIENCE = 'http://127.0.0.1:65531/mcp';

async function startAs(opts: Partial<LocalAuthServerOptions> = {}): Promise<{ as: LocalAuthServer; events: Array<Record<string, unknown>> }> {
  const events: Array<Record<string, unknown>> = [];
  const as = await startLocalAuthServer({ audience: AUDIENCE, log: (event) => events.push(event), ...opts });
  cleanups.push(() => as.close());
  return { as, events };
}

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

async function register(as: LocalAuthServer, redirectUris: readonly string[] = [REDIRECT]): Promise<Response> {
  return fetch(`${as.origin}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'oauth-renewal-test', redirect_uris: redirectUris }),
  });
}

async function registeredClient(as: LocalAuthServer): Promise<string> {
  const response = await register(as);
  expect(response.status).toBe(201);
  return ((await response.json()) as { client_id: string }).client_id;
}

function authorizeUrl(as: LocalAuthServer, params: Record<string, string | undefined>): string {
  const url = new URL(`${as.origin}/authorize`);
  for (const [name, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(name, value);
  return url.href;
}

function authorizeParams(clientId: string, challenge: string, extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    client_id: clientId,
    redirect_uri: REDIRECT,
    response_type: 'code',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'st_1',
    scope: 'mcp',
    resource: AUDIENCE,
    ...extra,
  };
}

async function token(as: LocalAuthServer, form: Record<string, string>): Promise<Response> {
  return fetch(`${as.origin}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
  });
}

/** Register, authorize (no passphrase) and redeem the code. */
async function signIn(as: LocalAuthServer): Promise<{ clientId: string; access: string; refresh: string; code: string; verifier: string }> {
  const clientId = await registeredClient(as);
  const { verifier, challenge } = pkce();
  const redirected = await fetch(authorizeUrl(as, authorizeParams(clientId, challenge)), { redirect: 'manual' });
  expect(redirected.status).toBe(302);
  const code = new URL(redirected.headers.get('location')!).searchParams.get('code')!;
  const granted = await token(as, { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT });
  expect(granted.status).toBe(200);
  const body = (await granted.json()) as { access_token: string; refresh_token: string };
  return { clientId, access: body.access_token, refresh: body.refresh_token, code, verifier };
}

// ─── The local authorization server ────────────────────────────────────────────

describe('local AS: a separate test authorization server', () => {
  it('local AS: both metadata documents name the issuer and carry subject_types_supported; there is no protected resource metadata route', async () => {
    const { as } = await startAs({ subjectTypesSupported: ['pairwise', 'public'] });
    for (const path of ['/.well-known/oauth-authorization-server', '/.well-known/openid-configuration']) {
      const metadata = (await (await fetch(`${as.origin}${path}`)).json()) as Record<string, unknown>;
      expect(metadata).toMatchObject({
        issuer: as.issuer,
        authorization_endpoint: `${as.origin}/authorize`,
        token_endpoint: `${as.origin}/token`,
        registration_endpoint: `${as.origin}/register`,
        jwks_uri: `${as.origin}/jwks`,
        code_challenge_methods_supported: ['S256'],
        subject_types_supported: ['pairwise', 'public'],
      });
    }
    expect(as.issuer).toBe(as.origin);
    expect((await fetch(`${as.origin}/.well-known/oauth-protected-resource`)).status).toBe(404);
    expect((await fetch(`${as.origin}/.well-known/oauth-protected-resource/mcp`)).status).toBe(404);
  });

  it('local AS: createOidcVerifier discovers it (exact issuer) and verifies its tokens: aud, client_id, scope, sub and the person claim', async () => {
    const { as } = await startAs();
    const verifier = await createOidcVerifier({ issuers: [{ issuer: as.issuer, audiences: [AUDIENCE] }], allowInsecureLocalhost: true });
    expect(verifier.metadata.get(as.issuer)).toEqual({ subjectTypesSupported: ['public'] });
    const { clientId, access } = await signIn(as);
    const info = await verifier.verifyAccessToken(access);
    expect(info.clientId).toBe(clientId);
    expect(info.scopes).toEqual(['mcp']);
    expect(info.extra).toMatchObject({ iss: as.issuer, sub: 'user:board', aud: AUDIENCE });
    expect((info.extra?.claims as Record<string, unknown>).oid).toBe('person:board');
  });

  it('local AS: the person claim is configurable', async () => {
    const { as } = await startAs({ personClaim: 'uid' });
    const { payload } = decodeJwt((await signIn(as)).access);
    expect(payload.uid).toBe('person:board');
    expect(Object.hasOwn(payload, 'oid')).toBe(false);
  });

  it('local AS: PKCE S256 is required, and the redirect carries the code, state and iss', async () => {
    const { as } = await startAs();
    const clientId = await registeredClient(as);
    const { challenge } = pkce();
    for (const extra of [{ code_challenge: undefined }, { code_challenge_method: 'plain' }, { code_challenge: 'short' }, { response_type: 'token' }]) {
      const refused = await fetch(authorizeUrl(as, authorizeParams(clientId, challenge, extra)), { redirect: 'manual' });
      expect(refused.status).toBe(400);
      expect(refused.headers.get('location')).toBeNull();
    }
    const ok = await fetch(authorizeUrl(as, authorizeParams(clientId, challenge)), { redirect: 'manual' });
    expect(ok.status).toBe(302);
    const to = new URL(ok.headers.get('location')!);
    expect(`${to.origin}${to.pathname}`).toBe(REDIRECT);
    expect(to.searchParams.get('code')).toMatch(/^ac_/);
    expect(to.searchParams.get('state')).toBe('st_1');
    expect(to.searchParams.get('iss')).toBe(as.issuer);
    expect(as.counts().authorize).toBe(1);
  });

  it('local AS: unknown clients, unregistered or non-loopback redirect URIs and foreign resources are refused', async () => {
    const { as } = await startAs();
    expect((await register(as, ['https://app.example/callback'])).status).toBe(400);
    expect((await register(as, [])).status).toBe(400);
    const clientId = await registeredClient(as);
    const { challenge } = pkce();
    for (const extra of [
      { client_id: 'cl_unknown' },
      { redirect_uri: 'http://127.0.0.1:65530/other' },
      { resource: 'https://other.test.invalid/mcp' },
    ]) {
      expect((await fetch(authorizeUrl(as, authorizeParams(clientId, challenge, extra)), { redirect: 'manual' })).status).toBe(400);
    }
    expect(as.counts().authorize).toBe(0);
  });

  it('local AS: with a public origin, https redirect URIs may register', async () => {
    const { as } = await startAs({ publicOrigin: 'https://as.test.invalid' });
    expect(as.origin).toBe('https://as.test.invalid');
    expect(as.issuer).toBe('https://as.test.invalid');
  });

  it('local AS: a code is single-use and bound to its client, redirect URI and PKCE verifier', async () => {
    const { as } = await startAs();
    const clientId = await registeredClient(as);
    const { verifier, challenge } = pkce();
    const codeFor = async (): Promise<string> =>
      new URL((await fetch(authorizeUrl(as, authorizeParams(clientId, challenge)), { redirect: 'manual' })).headers.get('location')!).searchParams.get('code')!;
    const base = { grant_type: 'authorization_code', client_id: clientId, redirect_uri: REDIRECT };
    expect((await token(as, { ...base, code: await codeFor(), code_verifier: pkce().verifier })).status).toBe(400);
    expect((await token(as, { ...base, code: await codeFor(), code_verifier: verifier, client_id: 'cl_other' })).status).toBe(400);
    expect((await token(as, { ...base, code: await codeFor(), code_verifier: verifier, redirect_uri: 'http://127.0.0.1:1/x' })).status).toBe(400);
    const code = await codeFor();
    expect((await token(as, { ...base, code, code_verifier: verifier })).status).toBe(200);
    expect((await token(as, { ...base, code, code_verifier: verifier })).status).toBe(400);
    expect(as.counts().tokenCode).toBe(1);
  });

  it('local AS: a code expires after two minutes', async () => {
    let offset = 0;
    const { as } = await startAs({ now: () => Date.now() + offset });
    const clientId = await registeredClient(as);
    const { verifier, challenge } = pkce();
    const location = (await fetch(authorizeUrl(as, authorizeParams(clientId, challenge)), { redirect: 'manual' })).headers.get('location')!;
    offset += 121_000;
    const code = new URL(location).searchParams.get('code')!;
    expect((await token(as, { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT })).status).toBe(400);
  });

  it('local AS: refresh tokens rotate, and reusing an old one revokes the whole family', async () => {
    const { as } = await startAs();
    const { clientId, refresh: first } = await signIn(as);
    const rotated = await token(as, { grant_type: 'refresh_token', refresh_token: first, client_id: clientId });
    expect(rotated.status).toBe(200);
    const second = ((await rotated.json()) as { refresh_token: string }).refresh_token;
    expect(second).not.toBe(first);
    // A second use of the old token fails, and revokes the family: the new one stops working too.
    expect((await token(as, { grant_type: 'refresh_token', refresh_token: first, client_id: clientId })).status).toBe(400);
    expect((await token(as, { grant_type: 'refresh_token', refresh_token: second, client_id: clientId })).status).toBe(400);
    expect(as.counts().tokenRefresh).toBe(1);
  });

  it("local AS: a refresh token works only for its own client", async () => {
    const { as } = await startAs();
    const { refresh } = await signIn(as);
    expect((await token(as, { grant_type: 'refresh_token', refresh_token: refresh, client_id: 'cl_other' })).status).toBe(400);
  });

  describe('local AS: passphrase on /authorize', () => {
    const PASSPHRASE = 'correct horse battery staple';

    async function passphraseSetup(): Promise<{ as: LocalAuthServer; params: Record<string, string | undefined>; events: Array<Record<string, unknown>> }> {
      const { as, events } = await startAs({ passphrase: PASSPHRASE });
      const clientId = await registeredClient(as);
      return { as, events, params: authorizeParams(clientId, pkce().challenge) };
    }

    async function submit(as: LocalAuthServer, params: Record<string, string | undefined>, passphrase: string | undefined): Promise<Response> {
      const form = new URLSearchParams();
      for (const [name, value] of Object.entries(params)) if (value !== undefined) form.set(name, value);
      if (passphrase !== undefined) form.set('passphrase', passphrase);
      return fetch(`${as.origin}/authorize`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
        redirect: 'manual',
      });
    }

    it('local AS: passphrase: GET /authorize returns a minimal HTML form and issues no code', async () => {
      const { as, params } = await passphraseSetup();
      const page = await fetch(authorizeUrl(as, params), { redirect: 'manual' });
      expect(page.status).toBe(200);
      expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8');
      expect(page.headers.get('location')).toBeNull();
      const html = await page.text();
      expect(html).toContain('<form method="post" action="/authorize">');
      expect(html).toContain('name="passphrase"');
      expect(html).not.toContain(PASSPHRASE);
      expect(as.counts().authorize).toBe(0);
    });

    it('local AS: passphrase: the correct passphrase redirects with a code', async () => {
      const { as, params } = await passphraseSetup();
      const ok = await submit(as, params, PASSPHRASE);
      expect(ok.status).toBe(302);
      expect(new URL(ok.headers.get('location')!).searchParams.get('code')).toMatch(/^ac_/);
      expect(as.counts().authorize).toBe(1);
    });

    it.each([
      ['wrong', 'tr0ub4dor&3'],
      ['missing', undefined],
    ])('local AS: passphrase: a %s passphrase gets 403 and no code', async (_label, passphrase) => {
      const { as, params } = await passphraseSetup();
      const refused = await submit(as, params, passphrase);
      expect(refused.status).toBe(403);
      expect(refused.headers.get('location')).toBeNull();
      expect(as.counts().authorize).toBe(0);
    });

    it('local AS: passphrase: it is single-use, so a second authorize with it gets 403', async () => {
      const { as, params } = await passphraseSetup();
      expect((await submit(as, params, PASSPHRASE)).status).toBe(302);
      const again = await submit(as, params, PASSPHRASE);
      expect(again.status).toBe(403);
      expect(again.headers.get('location')).toBeNull();
      expect((await fetch(authorizeUrl(as, params), { redirect: 'manual' })).status).toBe(403);
      expect(as.counts().authorize).toBe(1);
    });

    it('local AS: passphrase: after 10 wrong attempts even the right passphrase is refused', async () => {
      const { as, params } = await passphraseSetup();
      for (let i = 0; i < 10; i++) expect((await submit(as, params, `guess-${i}`)).status).toBe(403);
      expect((await submit(as, params, PASSPHRASE)).status).toBe(403);
      expect(as.counts().authorize).toBe(0);
    });

    // W7-H1: Chromium applies form-action to the redirect after the form POST, so 'self' alone
    // blocks the 302 to the client. The CSP adds the validated redirect_uri's origin, nothing more.
    it("local AS: passphrase: the form's CSP allows 'self' plus only the redirect_uri's origin", async () => {
      const { as, params } = await passphraseSetup();
      const page = await fetch(authorizeUrl(as, params), { redirect: 'manual' });
      expect(page.status).toBe(200);
      expect(page.headers.get('content-security-policy')).toBe(
        "default-src 'none'; form-action 'self' http://127.0.0.1:65530; frame-ancestors 'none'",
      );
      expect(page.headers.get('x-frame-options')).toBe('DENY');
    });

    it('local AS: passphrase: the CSP origin drops the path, query and default port, and keeps an IPv6 host', async () => {
      const { as } = await startAs({ passphrase: PASSPHRASE });
      const uris = ['http://[::1]:65529/cb?x=1', 'https://localhost:443/deep/path'];
      const clientId = ((await (await register(as, uris)).json()) as { client_id: string }).client_id;
      const csp = async (redirectUri: string): Promise<string | null> =>
        (await fetch(authorizeUrl(as, authorizeParams(clientId, pkce().challenge, { redirect_uri: redirectUri })))).headers.get('content-security-policy');
      expect(await csp(uris[0]!)).toBe("default-src 'none'; form-action 'self' http://[::1]:65529; frame-ancestors 'none'");
      expect(await csp(uris[1]!)).toBe("default-src 'none'; form-action 'self' https://localhost; frame-ancestors 'none'");
    });

    it('local AS: passphrase: a redirect_uri whose origin is not CSP-safe gets the bad redirect_uri error, not a weaker CSP', async () => {
      const probe = createServer();
      await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
      const port = (probe.address() as AddressInfo).port;
      await new Promise<void>((resolve) => probe.close(() => resolve()));
      const { as, events } = await startAs({ passphrase: PASSPHRASE, publicOrigin: 'https://as.test.invalid', port });
      const local = `http://127.0.0.1:${port}`;
      const hostile = 'https://evil;sandbox/cb';
      const registered = await fetch(`${local}/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ redirect_uris: [hostile] }),
      });
      expect(registered.status).toBe(201);
      const clientId = ((await registered.json()) as { client_id: string }).client_id;
      const url = new URL(authorizeUrl(as, authorizeParams(clientId, pkce().challenge, { redirect_uri: hostile })));
      const page = await fetch(`${local}${url.pathname}${url.search}`, { redirect: 'manual' });
      expect(page.status).toBe(400);
      expect(await page.json()).toEqual({ error: 'invalid_request', error_description: 'unknown client or redirect_uri' });
      expect(page.headers.get('content-security-policy')).toBeNull();
      expect(events.at(-1)).toMatchObject({ step: 'authorize', ok: false, reason: 'unknown client or redirect_uri' });
      expect(as.counts().authorize).toBe(0);
    });

    it('local AS: passphrase: form values are HTML-escaped', async () => {
      const { as, params } = await passphraseSetup();
      const html = await (await fetch(authorizeUrl(as, { ...params, state: '"><script>alert(1)</script>' }))).text();
      expect(html).not.toContain('<script>');
      expect(html).toContain('&#34;&#62;&#60;script&#62;');
    });
  });

  it('local AS: the log holds no token, code, refresh token, PKCE verifier or passphrase', async () => {
    const { as, events } = await startAs({ passphrase: 'pass-canary-91f3' });
    const clientId = await registeredClient(as);
    const { verifier, challenge } = pkce();
    const form = new URLSearchParams({ ...(authorizeParams(clientId, challenge) as Record<string, string>), passphrase: 'pass-canary-91f3' });
    const redirected = await fetch(`${as.origin}/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      redirect: 'manual',
    });
    const code = new URL(redirected.headers.get('location')!).searchParams.get('code')!;
    const granted = (await (
      await token(as, { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT })
    ).json()) as { access_token: string; refresh_token: string };
    const refreshed = (await (await token(as, { grant_type: 'refresh_token', refresh_token: granted.refresh_token, client_id: clientId })).json()) as {
      access_token: string;
    };
    const logged = JSON.stringify(events);
    expect(events.length).toBeGreaterThanOrEqual(4);
    for (const secret of [code, verifier, granted.access_token, granted.refresh_token, refreshed.access_token, 'pass-canary-91f3', 'eyJ']) {
      expect(logged).not.toContain(secret);
    }
  });
});

// ─── FU-02 precursor ───────────────────────────────────────────────────────────

/** A port that was free a moment ago (listen on 0, read it, close). */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', () => resolve()));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

/**
 * An in-memory OAuth client provider. The "browser" follows the authorization
 * redirect with `fetch(..., { redirect: 'manual' })` and keeps the callback.
 */
function memoryProvider(): { provider: OAuthClientProvider; callback(): URLSearchParams | undefined; tokenSaves(): number } {
  const store: { client?: unknown; tokens?: unknown; verifier?: string; discovery?: unknown; callback?: URLSearchParams; saves: number } = { saves: 0 };
  const provider: OAuthClientProvider = {
    get redirectUrl() {
      return REDIRECT;
    },
    get clientMetadata() {
      return {
        client_name: 'fu02-precursor',
        redirect_uris: [REDIRECT],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      };
    },
    state: () => 'st_fu02',
    clientInformation: () => store.client as never,
    saveClientInformation: (client) => {
      store.client = client;
    },
    tokens: () => store.tokens as never,
    saveTokens: (tokens) => {
      store.tokens = tokens;
      store.saves += 1;
    },
    saveCodeVerifier: (verifier) => {
      store.verifier = verifier;
    },
    codeVerifier: () => store.verifier ?? '',
    // Kept so the SDK can check that the callback comes from the authorization server it discovered (SEP-2352).
    saveDiscoveryState: (state) => {
      store.discovery = state;
    },
    discoveryState: () => store.discovery as never,
    redirectToAuthorization: async (authorizationUrl) => {
      const response = await fetch(authorizationUrl, { redirect: 'manual' });
      store.callback = new URL(response.headers.get('location') ?? '').searchParams;
    },
  };
  return { provider, callback: () => store.callback, tokenSaves: () => store.saves };
}

describe('FU-02 precursor: OAuth renewal with an SDK 2.x client against MCPack\'s own endpoint', () => {
  it.each([
    ['a 2026-07-28 client', 'modern'],
    ['a 2025-era client', 'legacy'],
  ] as const)('FU-02 precursor: %s signs in once, refreshes after expiry without a second authorize, and the next call succeeds', async (_label, era) => {
    const TTL = 60;
    let offsetMs = 0;
    const now = (): number => Date.now() + offsetMs;
    const port = await freePort();
    const mcpUrl = `http://127.0.0.1:${port}/mcp`;
    const events: Array<Record<string, unknown>> = [];
    const as = await startLocalAuthServer({ audience: mcpUrl, accessTtlSeconds: TTL, now, log: (event) => events.push(event) });
    cleanups.push(() => as.close());
    const verifier = await createOidcVerifier({
      issuers: [{ issuer: as.issuer, audiences: [mcpUrl] }],
      allowInsecureLocalhost: true,
      clockSkewSeconds: 0,
      now,
    });
    const server = await createMCPackServer({
      name: 'fu02-precursor',
      version: '1.0.0',
      tools: [
        {
          name: 'fu02_noop',
          description: 'A no-op test tool',
          inputSchema: { type: 'object', properties: {} },
          handler: (_args, ctx) => `ok for ${ctx.principal.subject}`,
        },
      ],
      roles: { tester: { tools: ['fu02_noop'] } },
      roleMapping: [{ when: { issuer: as.issuer }, role: 'tester' }],
      identity: {
        issuers: [{ issuer: as.issuer, namespace: 'fu02', tenant: 'single', person: { claim: 'oid' } }],
        resources: { mcp: mcpUrl },
        verifier,
      },
    });
    const listener = await server.createHttpListener();
    cleanups.push(() => listener.close());
    await new Promise<void>((resolve) => listener.server.listen(port, '127.0.0.1', () => resolve()));

    const { provider, callback, tokenSaves } = memoryProvider();
    const options = era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' as const } } } : {};
    const url = new URL(mcpUrl);
    let client = new Client({ name: 'fu02-precursor', version: '1.0.0' }, options);
    let transport = new StreamableHTTPClientTransport(url, { authProvider: provider });
    // The first attempt is refused with 401; the provider runs the authorization and keeps the callback.
    await expect(client.connect(transport)).rejects.toThrow();
    const params = callback();
    expect(params?.get('state')).toBe('st_fu02');
    await transport.finishAuth(params!);
    client = new Client({ name: 'fu02-precursor', version: '1.0.0' }, options);
    transport = new StreamableHTTPClientTransport(url, { authProvider: provider });
    await client.connect(transport);
    cleanups.push(() => client.close());

    const call = async (): Promise<string> => {
      const result = await client.callTool({ name: 'fu02_noop', arguments: {} });
      expect(result.isError).toBeFalsy();
      return (result.content as Array<{ text: string }>)[0]!.text;
    };
    expect(await call()).toBe('ok for user:board');
    expect(as.counts()).toEqual({ authorize: 1, tokenCode: 1, tokenRefresh: 0 });

    // The access token expires (both clocks move past its lifetime); the next call renews it.
    offsetMs += (TTL + 1) * 1000;
    expect(await call()).toBe('ok for user:board');
    // And once more, on the rotated refresh token.
    offsetMs += (TTL + 1) * 1000;
    expect(await call()).toBe('ok for user:board');

    const counts = as.counts();
    expect(counts.authorize).toBe(1);
    expect(counts.tokenCode).toBe(1);
    expect(counts.tokenRefresh).toBeGreaterThanOrEqual(1);
    expect(counts.tokenRefresh).toBe(2);
    expect(tokenSaves()).toBe(3);
    expect(events.filter((event) => event.step === 'authorize' && event.ok === true)).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain('eyJ');
  }, SLOW_TEST_TIMEOUT);
});
