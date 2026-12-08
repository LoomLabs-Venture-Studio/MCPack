/**
 * OIDC discovery tests IV-15 for `fetchIssuerMetadata` (plan 17-09), against
 * the identity kit's loopback issuer server (real HTTP) and crafted answers.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startIssuerServer } from '../../../test/support/identity-kit.js';
import type { IssuerServer } from '../../../test/support/identity-kit.js';
import { DiscoveryError, discoveryUrl, fetchIssuerMetadata } from '../src/discovery.js';
import type { FetchIssuerMetadataOptions } from '../src/discovery.js';

let server: IssuerServer | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
  vi.restoreAllMocks();
});

const LOOPBACK: FetchIssuerMetadataOptions = {
  fetch: globalThis.fetch,
  timeoutMs: 2_000,
  maxBytes: 65_536,
  allowInsecureLocalhost: true,
};

async function kitServer(): Promise<IssuerServer> {
  server = await startIssuerServer();
  return server;
}

/** Discovery against a crafted document for `https://issuer.test.invalid`. */
function crafted(document: unknown, contentType = 'application/json'): FetchIssuerMetadataOptions {
  return {
    ...LOOPBACK,
    allowInsecureLocalhost: false,
    fetch: vi.fn(async () => new Response(JSON.stringify(document), { status: 200, headers: { 'content-type': contentType } })) as unknown as typeof fetch,
  };
}

const ISSUER = 'https://issuer.test.invalid';
const JWKS = 'https://issuer.test.invalid/jwks';

async function expectDiscoveryError(pending: Promise<unknown>, kind: DiscoveryError['kind'], issuer: string): Promise<DiscoveryError> {
  const error = await pending.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(DiscoveryError);
  const discovery = error as DiscoveryError;
  expect(discovery.kind).toBe(kind);
  expect(discovery.issuer).toBe(issuer);
  expect(discovery.message).toContain(JSON.stringify(issuer));
  expect(discovery.message).toMatch(/^MCPack: /);
  return discovery;
}

describe('IV-15: OIDC discovery', () => {
  it('IV-15: the document is fetched once, and jwks_uri and subject_types_supported are returned', async () => {
    const s = await kitServer();
    const kit = s.addIssuer('a', { subjectTypesSupported: ['pairwise', 'public'] });
    const metadata = await fetchIssuerMetadata(kit.issuer, LOOPBACK);
    expect(metadata).toEqual({ jwksUri: `${kit.issuer}/jwks`, subjectTypesSupported: ['pairwise', 'public'] });
    expect(Object.isFrozen(metadata)).toBe(true);
    expect(Object.isFrozen(metadata.subjectTypesSupported)).toBe(true);
    expect(s.counts('a')).toEqual({ discovery: 1, jwks: 0 });
  });

  it('IV-15: a document naming a different issuer is refused (issuer mix-up)', async () => {
    const s = await kitServer();
    s.addIssuer('a', { discovery: { issuer: 'https://attacker.test.invalid' } });
    const error = await expectDiscoveryError(fetchIssuerMetadata(`${s.origin}/a`, LOOPBACK), 'issuer-mismatch', `${s.origin}/a`);
    expect(error.message).not.toContain('attacker');
  });

  it('IV-15: an issuer that differs only by a trailing slash is refused', async () => {
    const s = await kitServer();
    s.addIssuer('a', { discovery: { issuer: `${s.origin}/a/` } });
    await expectDiscoveryError(fetchIssuerMetadata(`${s.origin}/a`, LOOPBACK), 'issuer-mismatch', `${s.origin}/a`);
  });

  it('IV-15: a configured issuer with a trailing slash is discovered without a double slash and matched exactly', async () => {
    const s = await kitServer();
    s.addIssuer('a', { discovery: { issuer: `${s.origin}/a/` } });
    expect(discoveryUrl(`${s.origin}/a/`)).toBe(`${s.origin}/a/.well-known/openid-configuration`);
    const metadata = await fetchIssuerMetadata(`${s.origin}/a/`, LOOPBACK);
    expect(metadata.jwksUri).toBe(`${s.origin}/a/jwks`);
  });

  it('IV-15: issuer comparison is case-sensitive', async () => {
    await expectDiscoveryError(fetchIssuerMetadata(ISSUER, crafted({ issuer: ISSUER.toUpperCase(), jwks_uri: JWKS })), 'issuer-mismatch', ISSUER);
  });

  it.each([
    ['missing', undefined],
    ['http: on a non-loopback host', 'http://issuer.test.invalid/jwks'],
    ['not a URL', 'jwks'],
    ['a number', 42],
    ['carrying credentials', 'https://u:p@issuer.test.invalid/jwks'],
  ])('IV-15: a jwks_uri that is %s is refused', async (_label, jwksUri) => {
    await expectDiscoveryError(fetchIssuerMetadata(ISSUER, crafted({ issuer: ISSUER, jwks_uri: jwksUri })), 'document', ISSUER);
  });

  it('IV-15: a jwks_uri with a query or on another https host is accepted', async () => {
    expect((await fetchIssuerMetadata(ISSUER, crafted({ issuer: ISSUER, jwks_uri: 'https://keys.test.invalid/k?v=2' }))).jwksUri).toBe(
      'https://keys.test.invalid/k?v=2',
    );
  });

  it.each([
    ['missing', undefined],
    ['a string', 'public'],
    ['a list with a non-string', ['public', 7]],
    ['null', null],
  ])('IV-15: subject_types_supported that is %s is left out of the metadata', async (_label, types) => {
    const metadata = await fetchIssuerMetadata(ISSUER, crafted({ issuer: ISSUER, jwks_uri: JWKS, subject_types_supported: types }));
    expect(metadata).toEqual({ jwksUri: JWKS });
    expect(Object.hasOwn(metadata, 'subjectTypesSupported')).toBe(false);
  });

  it('IV-15: a document that is not a JSON object is refused', async () => {
    for (const document of [[ISSUER], 'issuer', null, 42]) {
      await expectDiscoveryError(fetchIssuerMetadata(ISSUER, crafted(document)), 'document', ISSUER);
    }
  });

  it.each([
    ['a redirect', 'redirect', 'fetch', /redirect refused/],
    ['an oversize document', 'oversize', 'response', /body larger than 65536 bytes/],
    ['a text/html answer', 'not-json', 'response', /content type is not JSON/],
  ] as const)('IV-15: %s is refused with the same hardening as the key set', async (_label, override, kind, outcome) => {
    const s = await kitServer();
    s.addIssuer('a');
    s.setResponseOverride('a', override, 'discovery');
    const error = await expectDiscoveryError(fetchIssuerMetadata(`${s.origin}/a`, LOOPBACK), kind, `${s.origin}/a`);
    expect(error.outcome).toMatch(outcome);
    expect(s.counts('a').discovery).toBe(1); // a redirect is never followed
  });

  it('IV-15: a discovery endpoint that never answers is cut off at the timeout', async () => {
    const s = await kitServer();
    s.addIssuer('a');
    s.setResponseOverride('a', 'slow', 'discovery');
    const started = Date.now();
    const error = await expectDiscoveryError(fetchIssuerMetadata(`${s.origin}/a`, { ...LOOPBACK, timeoutMs: 150 }), 'fetch', `${s.origin}/a`);
    expect(error.outcome).toBe('no complete answer within 150 ms');
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('IV-15: an unreachable issuer is refused', async () => {
    const s = await kitServer();
    s.addIssuer('a');
    s.setUnreachable(true);
    await expectDiscoveryError(fetchIssuerMetadata(`${s.origin}/a`, LOOPBACK), 'fetch', `${s.origin}/a`);
  });

  it.each([
    ['http: on a non-loopback host', 'http://issuer.test.invalid', true],
    ['http: on loopback without the switch', 'http://127.0.0.1:8443/a', false],
    ['a query', 'https://issuer.test.invalid?tenant=a', true],
    ['a fragment', 'https://issuer.test.invalid#a', true],
  ])('IV-15: an issuer URL with %s is refused without fetching', async (_label, issuer, allowInsecureLocalhost) => {
    const fetchImpl = vi.fn();
    await expect(
      fetchIssuerMetadata(issuer, { ...LOOPBACK, allowInsecureLocalhost, fetch: fetchImpl as unknown as typeof fetch }),
    ).rejects.toThrow(/^MCPack: /);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
