/**
 * `createOidcVerifier` tests (plan 17-09): option validation at creation,
 * discovery through the factory (IV-15), and end-to-end verification against
 * the identity kit's loopback issuer server, including the SDK's own
 * `verifyBearerToken`. Every token is minted per run; none is recorded.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { OAuthError, OAuthErrorCode, verifyBearerToken } from '@modelcontextprotocol/server';
import { AUDIENCE_APPROVER, AUDIENCE_MCP, startIssuerServer } from '../../../test/support/identity-kit.js';
import type { IssuerServer, TestIssuer } from '../../../test/support/identity-kit.js';
import { checkKeyForAlg, createOidcVerifier, verifyJws } from '../src/index.js';
import type { OidcIssuerOptions, OidcVerifier, OidcVerifierOptions } from '../src/index.js';
import { DiscoveryError } from '../src/discovery.js';

// ─── Fixtures ───

const ISSUER = 'https://issuer.test.invalid';
const JWKS = 'https://issuer.test.invalid/jwks';

let server: IssuerServer | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
  vi.restoreAllMocks();
});

async function kitServer(): Promise<IssuerServer> {
  server = await startIssuerServer();
  return server;
}

function silenceWarnings(): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(console, 'warn').mockImplementation(() => undefined);
}

async function expectRefusal(pending: Promise<unknown>, message: string): Promise<void> {
  const error = await pending.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(OAuthError);
  expect((error as OAuthError).code).toBe(OAuthErrorCode.InvalidToken);
  expect((error as OAuthError).message).toBe(message);
}

/** A verifier over loopback kit issuers (discovery on), with test-friendly defaults. */
async function loopbackVerifier(
  issuers: readonly TestIssuer[],
  overrides: Partial<OidcVerifierOptions> = {},
  issuerOverrides: Partial<OidcIssuerOptions> = {},
): Promise<OidcVerifier> {
  return createOidcVerifier({
    issuers: issuers.map((kit) => ({ issuer: kit.issuer, audiences: [AUDIENCE_MCP], ...issuerOverrides })),
    allowInsecureLocalhost: true,
    ...overrides,
  });
}

// ─── Option validation ───

describe('verifier: options are validated at creation', () => {
  const fetchSpy = (): typeof fetch & ReturnType<typeof vi.fn> =>
    vi.fn(async () => new Response('{}', { headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch &
      ReturnType<typeof vi.fn>;

  function valid(fetchImpl: typeof fetch): OidcVerifierOptions {
    return { issuers: [{ issuer: ISSUER, audiences: [AUDIENCE_MCP], jwksUri: JWKS, discovery: false }], fetch: fetchImpl };
  }

  type Mutation = (opts: Record<string, unknown>, issuer: Record<string, unknown>) => void;
  const cases: ReadonlyArray<readonly [string, Mutation]> = [
    ['an unknown option', (o) => (o.clockSkew = 60)],
    ['issuers missing', (o) => delete o.issuers],
    ['issuers empty', (o) => (o.issuers = [])],
    ['issuers not an array', (o) => (o.issuers = { issuer: ISSUER })],
    ['an issuer entry that is not an object', (o) => (o.issuers = ['https://issuer.test.invalid'])],
    ['an unknown issuer option', (_o, i) => (i.audience = AUDIENCE_MCP)],
    ['an issuer that is not a string', (_o, i) => (i.issuer = 42)],
    ['an http: issuer on a non-loopback host', (_o, i) => (i.issuer = 'http://issuer.test.invalid')],
    ['an http: loopback issuer without allowInsecureLocalhost', (_o, i) => (i.issuer = 'http://127.0.0.1:8443/a')],
    ['an issuer with a query', (_o, i) => (i.issuer = `${ISSUER}?a=1`)],
    ['an issuer with a fragment', (_o, i) => (i.issuer = `${ISSUER}#a`)],
    ['an issuer with credentials', (_o, i) => (i.issuer = 'https://u:p@issuer.test.invalid')],
    ['a duplicate issuer', (o, i) => (o.issuers = [i, { ...i }])],
    ['audiences missing', (_o, i) => delete i.audiences],
    ['audiences empty', (_o, i) => (i.audiences = [])],
    ['audiences not an array', (_o, i) => (i.audiences = AUDIENCE_MCP)],
    ['a non-URL audience', (_o, i) => (i.audiences = ['not a url'])],
    ['an http: audience on a non-loopback host', (_o, i) => (i.audiences = ['http://gate.test.invalid/mcp'])],
    ['an audience with a fragment', (_o, i) => (i.audiences = [`${AUDIENCE_MCP}#x`])],
    ['an audience with a query', (_o, i) => (i.audiences = [`${AUDIENCE_MCP}?x=1`])],
    ['a duplicate audience', (_o, i) => (i.audiences = [AUDIENCE_MCP, AUDIENCE_MCP])],
    ['a non-string audience', (_o, i) => (i.audiences = [42])],
    ['an http: jwksUri on a non-loopback host', (_o, i) => (i.jwksUri = 'http://issuer.test.invalid/jwks')],
    ['a jwksUri that is not a string', (_o, i) => (i.jwksUri = 42)],
    ['discovery that is not a boolean', (_o, i) => (i.discovery = 'no')],
    ['discovery: false without a jwksUri', (_o, i) => delete i.jwksUri],
    ['an empty typ list', (_o, i) => (i.typ = [])],
    ['typ that is not an array', (_o, i) => (i.typ = 'at+jwt')],
    ['an empty typ entry', (_o, i) => (i.typ = [''])],
    ['a typ entry with surrounding space', (_o, i) => (i.typ = [' at+jwt'])],
    ['a non-string typ entry', (_o, i) => (i.typ = [7])],
    ['clientIdClaims that is not an array', (_o, i) => (i.clientIdClaims = 'client_id')],
    ['an empty clientIdClaims entry', (_o, i) => (i.clientIdClaims = [''])],
    ['a non-string scopeClaims entry', (_o, i) => (i.scopeClaims = [null])],
    ['an empty tenantClaim', (_o, i) => (i.tenantClaim = '')],
    ['a non-string tenantClaim', (_o, i) => (i.tenantClaim = 42)],
    ['empty algorithms', (o) => (o.algorithms = [])],
    ['algorithms that is not an array', (o) => (o.algorithms = 'ES256')],
    ['algorithm HS256', (o) => (o.algorithms = ['ES256', 'HS256'])],
    ['algorithm none', (o) => (o.algorithms = ['none'])],
    ['a duplicate algorithm', (o) => (o.algorithms = ['ES256', 'ES256'])],
    ['clockSkewSeconds -1', (o) => (o.clockSkewSeconds = -1)],
    ['clockSkewSeconds 301', (o) => (o.clockSkewSeconds = 301)],
    ['clockSkewSeconds NaN', (o) => (o.clockSkewSeconds = Number.NaN)],
    ['clockSkewSeconds Infinity', (o) => (o.clockSkewSeconds = Number.POSITIVE_INFINITY)],
    ['clockSkewSeconds as a string', (o) => (o.clockSkewSeconds = '60')],
    ['minRefetchIntervalMs 999', (o) => (o.minRefetchIntervalMs = 999)],
    ['minRefetchIntervalMs 1500.5', (o) => (o.minRefetchIntervalMs = 1500.5)],
    ['minRefetchIntervalMs above maxKeyAgeMs', (o) => (o.minRefetchIntervalMs = 700_000)],
    ['maxKeyAgeMs above 24 hours', (o) => (o.maxKeyAgeMs = 86_400_001)],
    ['maxKeyAgeMs 0', (o) => (o.maxKeyAgeMs = 0)],
    ['timeoutMs 99', (o) => (o.timeoutMs = 99)],
    ['timeoutMs 30001', (o) => (o.timeoutMs = 30_001)],
    ['timeoutMs NaN', (o) => (o.timeoutMs = Number.NaN)],
    ['maxResponseBytes 1023', (o) => (o.maxResponseBytes = 1_023)],
    ['maxResponseBytes above 1 MiB', (o) => (o.maxResponseBytes = 1_048_577)],
    ['maxTokenBytes 1023', (o) => (o.maxTokenBytes = 1_023)],
    ['maxTokenBytes above 64 KiB', (o) => (o.maxTokenBytes = 65_537)],
    ['allowInsecureLocalhost that is not a boolean', (o) => (o.allowInsecureLocalhost = 'yes')],
    ['fetch that is not a function', (o) => (o.fetch = 'fetch')],
    ['now that is not a function', (o) => (o.now = 42)],
    ['now returning NaN', (o) => (o.now = () => Number.NaN)],
    ['now returning a string', (o) => (o.now = () => '1900000000000')],
  ];

  it('verifier: the valid baseline is accepted and fetches nothing at creation', async () => {
    const fetchImpl = fetchSpy();
    const verifier = await createOidcVerifier(valid(fetchImpl));
    expect(typeof verifier.verifyAccessToken).toBe('function');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(verifier.fetchCounts()).toEqual({ jwks: 0, discovery: 0 });
  });

  it.each(cases)('verifier: %s is refused at creation, before any fetch', async (_label, mutate) => {
    const fetchImpl = fetchSpy();
    const opts = valid(fetchImpl) as unknown as Record<string, unknown>;
    const issuer = { ...(opts.issuers as Record<string, unknown>[])[0] };
    opts.issuers = [issuer];
    mutate(opts, issuer);
    await expect(createOidcVerifier(opts as unknown as OidcVerifierOptions)).rejects.toThrow(/^MCPack: createOidcVerifier /);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([['undefined', undefined], ['null', null], ['a string', 'https://issuer.test.invalid'], ['an array', []]])(
    'verifier: options that are %s are refused',
    async (_label, opts) => {
      await expect(createOidcVerifier(opts as unknown as OidcVerifierOptions)).rejects.toThrow(/^MCPack: createOidcVerifier /);
    },
  );

  it('verifier: every bound is inclusive', async () => {
    const fetchImpl = fetchSpy();
    const base = valid(fetchImpl);
    await expect(
      createOidcVerifier({
        ...base,
        clockSkewSeconds: 300,
        minRefetchIntervalMs: 86_400_000,
        maxKeyAgeMs: 86_400_000,
        timeoutMs: 30_000,
        maxResponseBytes: 1_048_576,
        maxTokenBytes: 65_536,
      }),
    ).resolves.toBeDefined();
    await expect(
      createOidcVerifier({
        ...base,
        clockSkewSeconds: 0,
        minRefetchIntervalMs: 1_000,
        maxKeyAgeMs: 1_000,
        timeoutMs: 100,
        maxResponseBytes: 1_024,
        maxTokenBytes: 1_024,
      }),
    ).resolves.toBeDefined();
  });

  it('verifier: a refusal names the option and never fetches, even when discovery would be needed', async () => {
    const fetchImpl = fetchSpy();
    await expect(
      createOidcVerifier({ issuers: [{ issuer: ISSUER, audiences: [AUDIENCE_MCP] }], fetch: fetchImpl, clockSkewSeconds: 3_600 }),
    ).rejects.toThrow('MCPack: createOidcVerifier clockSkewSeconds must be a number from 0 to 300, but it is 3600.');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('verifier: the global fetch is required when none is injected', async () => {
    vi.stubGlobal('fetch', undefined);
    try {
      await expect(createOidcVerifier({ issuers: [{ issuer: ISSUER, audiences: [AUDIENCE_MCP], jwksUri: JWKS, discovery: false }] })).rejects.toThrow(
        /^MCPack: createOidcVerifier fetch must be a function/,
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

// ─── IV-15 through the factory ───

describe('IV-15: discovery through createOidcVerifier', () => {
  it('IV-15: creation rejects when discovery names another issuer, even with an explicit jwksUri', async () => {
    const s = await kitServer();
    const kit = s.addIssuer('a', { discovery: { issuer: `${s.origin}/a/` } });
    for (const extra of [{}, { jwksUri: `${kit.issuer}/jwks` }]) {
      const error = await loopbackVerifier([kit], {}, extra).then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(DiscoveryError);
      expect((error as DiscoveryError).kind).toBe('issuer-mismatch');
    }
  });

  it("IV-15: the jwks_uri from discovery is the one fetched", async () => {
    const s = await kitServer();
    const b = s.addIssuer('b');
    const a = s.addIssuer('a', { discovery: { jwks_uri: `${b.issuer}/jwks` } });
    const verifier = await loopbackVerifier([a]);
    // a's token is signed with a's key, which b's key set lacks: refused, and only b's JWKS was fetched.
    await expectRefusal(verifier.verifyAccessToken(a.mint()), 'unknown signing key');
    expect(s.counts('b').jwks).toBe(1);
    expect(s.counts('a').jwks).toBe(0);
  });

  it('IV-15: a configured jwksUri wins over the discovered one', async () => {
    const s = await kitServer();
    const b = s.addIssuer('b');
    const a = s.addIssuer('a', { discovery: { jwks_uri: `${b.issuer}/jwks` } });
    const verifier = await loopbackVerifier([a], {}, { jwksUri: `${a.issuer}/jwks` });
    expect((await verifier.verifyAccessToken(a.mint())).extra?.iss).toBe(a.issuer);
    expect(s.counts('a')).toEqual({ discovery: 1, jwks: 1 });
    expect(s.counts('b').jwks).toBe(0);
  });

  it('IV-15: subject_types_supported appears in metadata, which is a read-only Map', async () => {
    const s = await kitServer();
    const pairwise = s.addIssuer('pw', { subjectTypesSupported: ['pairwise'] });
    const open = s.addIssuer('pub', { subjectTypesSupported: ['public', 'pairwise'] });
    const verifier = await loopbackVerifier([pairwise, open]);
    expect(verifier.metadata).toBeInstanceOf(Map);
    expect(verifier.metadata.get(pairwise.issuer)).toEqual({ subjectTypesSupported: ['pairwise'] });
    expect(verifier.metadata.get(open.issuer)).toEqual({ subjectTypesSupported: ['public', 'pairwise'] });
    expect([...verifier.metadata.keys()]).toEqual([pairwise.issuer, open.issuer]);
    expect(() => (verifier.metadata as Map<string, unknown>).set('x', {})).toThrow(/read-only/);
    expect(() => (verifier.metadata as Map<string, unknown>).delete(open.issuer)).toThrow(/read-only/);
    expect(() => (verifier.metadata as Map<string, unknown>).clear()).toThrow(/read-only/);
    expect(Object.isFrozen(verifier.metadata.get(open.issuer))).toBe(true);
  });

  it('IV-15: with discovery: false and a jwksUri nothing is fetched at creation, and metadata has no subject types', async () => {
    const s = await kitServer();
    const kit = s.addIssuer('a');
    const verifier = await loopbackVerifier([kit], {}, { jwksUri: `${kit.issuer}/jwks`, discovery: false });
    expect(s.counts('a')).toEqual({ discovery: 0, jwks: 0 });
    expect(verifier.metadata.get(kit.issuer)).toEqual({});
    expect(verifier.fetchCounts()).toEqual({ jwks: 0, discovery: 0 });
  });

  it('IV-15: discovery unreachable with a jwksUri: creation succeeds without subject types and logs one line', async () => {
    const warn = silenceWarnings();
    const s = await kitServer();
    const kit = s.addIssuer('a');
    s.setResponseOverride('a', 'not-json', 'discovery');
    const verifier = await loopbackVerifier([kit], {}, { jwksUri: `${kit.issuer}/jwks` });
    expect(verifier.metadata.get(kit.issuer)).toEqual({});
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]?.[0]);
    expect(line).toBe(
      `MCPack: OIDC discovery failed for issuer ${JSON.stringify(kit.issuer)} (response: content type is not JSON); ` +
        'using the configured jwksUri. No subject-type metadata is available for this issuer.',
    );
    expect((await verifier.verifyAccessToken(kit.mint())).extra?.iss).toBe(kit.issuer);
  });

  it('IV-15: discovery unreachable without a jwksUri: creation rejects naming the issuer', async () => {
    const s = await kitServer();
    const kit = s.addIssuer('a');
    s.setUnreachable(true);
    const error = await loopbackVerifier([kit]).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(DiscoveryError);
    expect((error as Error).message).toContain(JSON.stringify(kit.issuer));
  });
});

// ─── End to end ───

describe('verifier: end to end over the loopback issuer server', () => {
  it('verifier: an expired token stays refused when the system clock steps back (fix/19-iv14)', async () => {
    const s = await kitServer();
    const kit = s.addIssuer('step');
    let t = Date.now();
    const verifier = await loopbackVerifier([kit], { now: () => t, clockSkewSeconds: 0 });
    const token = kit.mint({}, { nowSeconds: Math.floor(t / 1000), ttlSeconds: 60 });
    expect((await verifier.verifyAccessToken(token)).extra).toMatchObject({ iss: kit.issuer });
    t += 61_000;
    await expectRefusal(verifier.verifyAccessToken(token), 'token expired');
    t -= 30_000; // the system clock steps back inside the token's lifetime: the verifier's clock holds
    await expectRefusal(verifier.verifyAccessToken(token), 'token expired');
  });

  it('verifier: tokens from an ES256 and an RS256 issuer verify through verifyAccessToken', async () => {
    const s = await kitServer();
    const es = s.addIssuer('es');
    const rs = s.addIssuer('rs', { alg: 'RS256' });
    const verifier = await loopbackVerifier([es, rs]);
    const fromEs = await verifier.verifyAccessToken(es.mint({ sub: 'user-es' }));
    const fromRs = await verifier.verifyAccessToken(rs.mint({ sub: 'user-rs' }));
    expect(fromEs.extra).toMatchObject({ iss: es.issuer, sub: 'user-es', aud: AUDIENCE_MCP });
    expect(fromRs.extra).toMatchObject({ iss: rs.issuer, sub: 'user-rs', aud: AUDIENCE_MCP });
    expect(fromEs.resource?.href).toBe(AUDIENCE_MCP);
    expect(fromEs.clientId).toBe('app-a');
    expect(fromEs.scopes).toEqual(['mcp']);
  });

  it("verifier: tokens verify through the SDK's verifyBearerToken with expectedResource", async () => {
    const s = await kitServer();
    const es = s.addIssuer('es');
    const rs = s.addIssuer('rs', { alg: 'RS256' });
    const verifier = await loopbackVerifier([es, rs]);
    for (const kit of [es, rs]) {
      const info = await verifyBearerToken(`Bearer ${kit.mint()}`, { verifier, expectedResource: new URL(AUDIENCE_MCP) });
      expect(info.extra?.iss).toBe(kit.issuer);
    }
  });

  it('verifier: an approver-audience token fails verifyBearerToken when the MCP resource is expected', async () => {
    const s = await kitServer();
    const kit = s.addIssuer('a');
    const verifier = await loopbackVerifier([kit], {}, { audiences: [AUDIENCE_MCP, AUDIENCE_APPROVER] });
    const token = kit.mint({}, { aud: AUDIENCE_APPROVER });
    expect((await verifier.verifyAccessToken(token)).resource?.href).toBe(AUDIENCE_APPROVER);
    const error = await verifyBearerToken(`Bearer ${token}`, { verifier, expectedResource: new URL(AUDIENCE_MCP) }).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(OAuthError);
    expect((error as OAuthError).code).toBe(OAuthErrorCode.InvalidToken);
  });

  it('verifier: fetchCounts reports discovery and JWKS fetches', async () => {
    const s = await kitServer();
    const es = s.addIssuer('es');
    const rs = s.addIssuer('rs', { alg: 'RS256' });
    const verifier = await loopbackVerifier([es, rs]);
    expect(verifier.fetchCounts()).toEqual({ jwks: 0, discovery: 2 });
    await verifier.verifyAccessToken(es.mint());
    await verifier.verifyAccessToken(rs.mint());
    await verifier.verifyAccessToken(es.mint());
    expect(verifier.fetchCounts()).toEqual({ jwks: 2, discovery: 2 });
  });

  it('verifier: two verifier instances share no state', async () => {
    const s = await kitServer();
    const kit = s.addIssuer('a');
    const first = await loopbackVerifier([kit]);
    const second = await loopbackVerifier([kit]);
    await first.verifyAccessToken(kit.mint());
    expect(first.fetchCounts()).toEqual({ jwks: 1, discovery: 1 });
    expect(second.fetchCounts()).toEqual({ jwks: 0, discovery: 1 });
    await second.verifyAccessToken(kit.mint());
    expect(s.counts('a')).toEqual({ discovery: 2, jwks: 2 });
  });

  it('verifier: 50 concurrent tokens with unknown kids cause exactly one JWKS fetch (FU-19)', async () => {
    const s = await kitServer();
    const kit = s.addIssuer('a');
    const verifier = await loopbackVerifier([kit]);
    s.setJwksDelayMs(50);
    const tokens = Array.from({ length: 50 }, () => kit.mint({}, { header: { kid: `k-${randomUUID()}` } }));
    await Promise.all(tokens.map((token) => expectRefusal(verifier.verifyAccessToken(token), 'unknown signing key')));
    expect(s.counts('a').jwks).toBe(1);
  });

  it('verifier: the default typ list accepts at+jwt, application/at+jwt and JWT, and refuses a token without typ', async () => {
    const s = await kitServer();
    const kit = s.addIssuer('a');
    const verifier = await loopbackVerifier([kit]);
    for (const typ of ['at+jwt', 'application/at+jwt', 'JWT', 'jwt']) {
      expect((await verifier.verifyAccessToken(kit.mint({}, { header: { typ } }))).extra?.iss, typ).toBe(kit.issuer);
    }
    await expectRefusal(verifier.verifyAccessToken(kit.mint({}, { header: { typ: undefined } })), 'unsupported token type');
  });

  it('verifier: a key set failure at verification time refuses the token and logs one line naming the issuer', async () => {
    const warn = silenceWarnings();
    const s = await kitServer();
    const kit = s.addIssuer('a');
    const verifier = await loopbackVerifier([kit]);
    s.setUnreachable(true);
    const token = kit.mint({ sub: 'secret-subject' });
    await expectRefusal(verifier.verifyAccessToken(token), 'unknown signing key');
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]?.[0]);
    expect(line).toContain(`for issuer ${JSON.stringify(kit.issuer)}`);
    for (const secret of ['secret-subject', token, kit.activeKid]) expect(line).not.toContain(secret);
  });

  it('verifier: the injected clock drives expiry and the key cache', async () => {
    const s = await kitServer();
    const kit = s.addIssuer('a');
    let nowMs = 1_000_000_000_000;
    const verifier = await loopbackVerifier([kit], { now: () => nowMs, maxKeyAgeMs: 60_000, minRefetchIntervalMs: 1_000 });
    const token = kit.mint({}, { nowSeconds: 1_000_000_000 });
    expect((await verifier.verifyAccessToken(token)).expiresAt).toBe(1_000_000_300);
    nowMs += 300_000 + 61_000; // past exp + the default 60 s skew, and past the key age
    await expectRefusal(verifier.verifyAccessToken(token), 'token expired');
    expect(s.counts('a').jwks).toBe(2); // stale keys were refreshed before the claims were checked
  });

  it('verifier: options are copied at creation, so later changes have no effect', async () => {
    const s = await kitServer();
    const kit = s.addIssuer('a');
    const audiences = [AUDIENCE_MCP];
    const verifier = await createOidcVerifier({ issuers: [{ issuer: kit.issuer, audiences }], allowInsecureLocalhost: true });
    audiences.push(AUDIENCE_APPROVER);
    await expectRefusal(verifier.verifyAccessToken(kit.mint({}, { aud: AUDIENCE_APPROVER })), 'invalid audience');
    expect(Object.isFrozen(verifier)).toBe(true);
  });

  it('verifier: algorithms narrow what is accepted, end to end', async () => {
    const s = await kitServer();
    const rs = s.addIssuer('rs', { alg: 'RS256' });
    const verifier = await loopbackVerifier([rs], { algorithms: ['ES256'] });
    await expectRefusal(verifier.verifyAccessToken(rs.mint()), 'unsupported algorithm');
  });

  it('verifier: tenantClaim, clientIdClaims and scopeClaims reach the token checks', async () => {
    const s = await kitServer();
    const kit = s.addIssuer('a');
    const verifier = await loopbackVerifier([kit], {}, { tenantClaim: 'tid', clientIdClaims: ['azp'], scopeClaims: ['scp'] });
    const info = await verifier.verifyAccessToken(kit.mint({ azp: 'app-z', scp: ['files.read'] }));
    expect(info.extra?.tenant).toBe('tenant-1');
    expect(info.clientId).toBe('app-z');
    expect(info.scopes).toEqual(['files.read']);
  });

  it('verifier: verifyJws and checkKeyForAlg are still exported', () => {
    expect(typeof verifyJws).toBe('function');
    expect(typeof checkKeyForAlg).toBe('function');
  });
});
