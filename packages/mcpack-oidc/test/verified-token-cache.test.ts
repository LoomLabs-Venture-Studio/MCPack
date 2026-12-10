/**
 * The verified-signature cache (plan 17-15): a repeated token skips only the
 * public-key operation; every other check still runs. Signature operations
 * are counted through a spy on `node:crypto`'s `verify`, which the verifier
 * calls once per signature it computes. Every token is minted per run.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPublicKey, verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { OAuthError, OAuthErrorCode } from '@modelcontextprotocol/server';
import { AUDIENCE_APPROVER, AUDIENCE_MCP, TestIssuer, startIssuerServer } from '../../../test/support/identity-kit.js';
import type { IssuerServer } from '../../../test/support/identity-kit.js';
import { createOidcVerifier } from '../src/index.js';
import type { OidcVerifierOptions } from '../src/index.js';
import { verifyJwsCached } from '../src/jws.js';
import type { IssuerVerifyConfig, JwsVerifyOptions } from '../src/jws.js';
import { JwksCache } from '../src/jwks.js';
import { SIGNATURE_CACHE_BOUNDS, SignatureCache } from '../src/signature-cache.js';

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return { ...actual, verify: vi.fn(actual.verify) };
});

const verifySpy = vi.mocked(verify);

let server: IssuerServer | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
  verifySpy.mockClear();
  vi.restoreAllMocks();
});

async function expectRefusal(pending: Promise<unknown>, message: string): Promise<void> {
  const error = await pending.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(OAuthError);
  expect((error as OAuthError).code).toBe(OAuthErrorCode.InvalidToken);
  expect((error as OAuthError).message).toBe(message);
}

/** Signature operations since the last call. */
function signatureOps(): number {
  const count = verifySpy.mock.calls.length;
  verifySpy.mockClear();
  return count;
}

/** A loopback issuer and a verifier over it, with an injectable clock. */
async function setup(overrides: Partial<OidcVerifierOptions> = {}, clock?: { ms: number }) {
  server = await startIssuerServer();
  const kit = server.addIssuer('a');
  const verifier = await createOidcVerifier({
    issuers: [{ issuer: kit.issuer, audiences: [AUDIENCE_MCP] }],
    allowInsecureLocalhost: true,
    ...(clock === undefined ? {} : { now: () => clock.ms }),
    ...overrides,
  });
  signatureOps();
  return { s: server, kit, verifier };
}

/** Replace one character in the middle of a token segment (0 header, 1 payload, 2 signature) with another base64url character. */
function flip(token: string, segment: 0 | 1 | 2): string {
  const parts = token.split('.');
  const text = parts[segment]!;
  const at = Math.floor(text.length / 2);
  const replacement = text[at] === 'A' ? 'B' : 'A';
  parts[segment] = `${text.slice(0, at)}${replacement}${text.slice(at + 1)}`;
  return parts.join('.');
}

const T0_SECONDS = 1_900_000_000;

// ─── End to end through createOidcVerifier ───

describe('verified-token cache: end to end', () => {
  it('cache: a second verification of the same token skips the signature operation and returns the same AuthInfo', async () => {
    const { kit, verifier } = await setup();
    const token = kit.mint();
    const first = await verifier.verifyAccessToken(token);
    expect(signatureOps()).toBe(1);
    const second = await verifier.verifyAccessToken(token);
    expect(signatureOps()).toBe(0);
    expect(second).toEqual(first);
    // A different token is a miss.
    await verifier.verifyAccessToken(kit.mint());
    expect(signatureOps()).toBe(1);
  });

  it('cache: a token whose exp passes while it is cached is refused', async () => {
    const clock = { ms: T0_SECONDS * 1000 };
    const { kit, verifier } = await setup({ maxKeyAgeMs: 86_400_000, verifiedTokenCache: { maxTtlMs: 3_600_000 } }, clock);
    const token = kit.mint({}, { nowSeconds: T0_SECONDS, ttlSeconds: 120 });
    await verifier.verifyAccessToken(token);
    clock.ms += 60_000;
    await verifier.verifyAccessToken(token);
    expect(signatureOps()).toBe(1); // the second call was a hit
    clock.ms = (T0_SECONDS + 120 + 60) * 1000; // exp plus the default 60 s skew
    await expectRefusal(verifier.verifyAccessToken(token), 'token expired');
  });

  it('cache: a clock moved back does not move the verifier’s clock (fix/19-iv14); nbf on a hit is checked by the hit-path tests', async () => {
    const clock = { ms: (T0_SECONDS + 200) * 1000 };
    const { kit, verifier } = await setup({ maxKeyAgeMs: 86_400_000 }, clock);
    const token = kit.mint({}, { nowSeconds: T0_SECONDS, nbf: T0_SECONDS + 100, ttlSeconds: 3_000 });
    await verifier.verifyAccessToken(token);
    expect(signatureOps()).toBe(1);
    clock.ms = (T0_SECONDS + 100 - 61) * 1000; // before nbf minus the skew, on the injected clock
    // The verifier's clock never goes below the latest value it read: the token is still valid, served from the cache.
    expect((await verifier.verifyAccessToken(token)).extra).toMatchObject({ iss: kit.issuer });
    expect(signatureOps()).toBe(0);
  });

  it.each([
    ['the header', 0],
    ['the payload', 1],
    ['the signature', 2],
  ] as const)('cache: one changed character in %s misses the cache and fails', async (_label, segment) => {
    const { kit, verifier } = await setup();
    const token = kit.mint();
    await verifier.verifyAccessToken(token);
    signatureOps();
    const changed = flip(token, segment);
    expect(changed).not.toBe(token);
    const error = await verifier.verifyAccessToken(changed).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(OAuthError);
    // A signature segment change reaches (and fails) the signature check: proof it was not a hit.
    if (segment === 2) {
      expect((error as OAuthError).message).toBe('invalid signature');
      expect(signatureOps()).toBe(1);
    }
    signatureOps();
    // The original still verifies, from the cache.
    await verifier.verifyAccessToken(token);
    expect(signatureOps()).toBe(0);
  });

  it('cache: a token that fails a check after its signature verified is never cached', async () => {
    const { kit, verifier } = await setup();
    const wrongAudience = kit.mint({}, { aud: AUDIENCE_APPROVER });
    await expectRefusal(verifier.verifyAccessToken(wrongAudience), 'invalid audience');
    await expectRefusal(verifier.verifyAccessToken(wrongAudience), 'invalid audience');
    expect(signatureOps()).toBe(2);
    const badScope = kit.mint({ scope: 42 });
    await expectRefusal(verifier.verifyAccessToken(badScope), 'invalid claims');
    await expectRefusal(verifier.verifyAccessToken(badScope), 'invalid claims');
    expect(signatureOps()).toBe(2);
    const badSignature = kit.forge('bad-signature');
    await expectRefusal(verifier.verifyAccessToken(badSignature), 'invalid signature');
    await expectRefusal(verifier.verifyAccessToken(badSignature), 'invalid signature');
    expect(signatureOps()).toBe(2);
  });

  it('cache: a key set refetch clears it, so the next call verifies the signature again', async () => {
    const clock = { ms: T0_SECONDS * 1000 };
    const { s, kit, verifier } = await setup({ maxKeyAgeMs: 60_000, minRefetchIntervalMs: 1_000 }, clock);
    const token = kit.mint({}, { nowSeconds: T0_SECONDS, ttlSeconds: 3_000 });
    await verifier.verifyAccessToken(token);
    await verifier.verifyAccessToken(token);
    expect(signatureOps()).toBe(1);
    clock.ms += 61_000; // keys past their maximum age: the next call refetches them
    await verifier.verifyAccessToken(token);
    expect(s.counts('a').jwks).toBe(2);
    expect(signatureOps()).toBe(1);
    await verifier.verifyAccessToken(token);
    expect(signatureOps()).toBe(0);
  });

  it('cache: a refetch attempt clears it even when the fetch fails and the old keys stay in use', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const clock = { ms: T0_SECONDS * 1000 };
    const { s, kit, verifier } = await setup({ maxKeyAgeMs: 600_000, minRefetchIntervalMs: 1_000 }, clock);
    const token = kit.mint({}, { nowSeconds: T0_SECONDS, ttlSeconds: 3_000 });
    await verifier.verifyAccessToken(token);
    signatureOps();
    clock.ms += 2_000; // past the refetch interval; the keys are still fresh
    s.setUnreachable(true);
    await expectRefusal(verifier.verifyAccessToken(kit.mint({}, { header: { kid: 'k-unknown' } })), 'unknown signing key');
    expect(s.counts('a').jwks).toBe(1); // the failed attempt is not counted by the server
    expect(warn).toHaveBeenCalledTimes(1);
    await verifier.verifyAccessToken(token); // the same key object is still served, but the entry is gone
    expect(signatureOps()).toBe(1);
  });

  it('cache: after a key rotation that removes the kid, the token is verified in full again (and refused)', async () => {
    const clock = { ms: T0_SECONDS * 1000 };
    const { kit, verifier } = await setup({ maxKeyAgeMs: 60_000, minRefetchIntervalMs: 1_000 }, clock);
    const oldKid = kit.activeKid;
    const token = kit.mint({}, { nowSeconds: T0_SECONDS, ttlSeconds: 3_000 });
    await verifier.verifyAccessToken(token);
    signatureOps();
    kit.rotate();
    kit.retire(oldKid);
    clock.ms += 61_000;
    await expectRefusal(verifier.verifyAccessToken(token), 'unknown signing key');
    // A token signed by the new key verifies (and is then cached).
    const fresh = kit.mint({}, { nowSeconds: T0_SECONDS + 61, ttlSeconds: 3_000 });
    await verifier.verifyAccessToken(fresh);
    await verifier.verifyAccessToken(fresh);
    expect(signatureOps()).toBe(1);
  });

  it('cache: no hit is served on a key past maxKeyAgeMs', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const clock = { ms: T0_SECONDS * 1000 };
    const { s, kit, verifier } = await setup({ maxKeyAgeMs: 60_000, minRefetchIntervalMs: 1_000 }, clock);
    const token = kit.mint({}, { nowSeconds: T0_SECONDS, ttlSeconds: 3_000 });
    await verifier.verifyAccessToken(token);
    signatureOps();
    s.setUnreachable(true);
    clock.ms += 61_000; // the token and its cache entry are still valid; the key is not
    await expectRefusal(verifier.verifyAccessToken(token), 'unknown signing key');
    expect(signatureOps()).toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('cache: maxEntries holds, and the oldest entry is evicted first', async () => {
    const { kit, verifier } = await setup({ verifiedTokenCache: { maxEntries: 2 } });
    const [t1, t2, t3] = [kit.mint(), kit.mint(), kit.mint()];
    for (const token of [t1, t2, t3]) await verifier.verifyAccessToken(token);
    expect(signatureOps()).toBe(3);
    await verifier.verifyAccessToken(t3);
    await verifier.verifyAccessToken(t2);
    expect(signatureOps()).toBe(0);
    await verifier.verifyAccessToken(t1); // evicted when t3 was added
    expect(signatureOps()).toBe(1);
  });

  it('cache: an entry expires maxTtlMs after insertion (injected clock)', async () => {
    const clock = { ms: T0_SECONDS * 1000 };
    const { kit, verifier } = await setup({ maxKeyAgeMs: 86_400_000, verifiedTokenCache: { maxTtlMs: 1_000 } }, clock);
    const token = kit.mint({}, { nowSeconds: T0_SECONDS, ttlSeconds: 3_000 });
    await verifier.verifyAccessToken(token);
    clock.ms += 999;
    await verifier.verifyAccessToken(token);
    expect(signatureOps()).toBe(1);
    clock.ms += 1;
    await verifier.verifyAccessToken(token);
    expect(signatureOps()).toBe(1);
  });

  it('cache: with verifiedTokenCache false, every call computes the signature', async () => {
    const { kit, verifier } = await setup({ verifiedTokenCache: false });
    const token = kit.mint();
    for (let i = 0; i < 3; i++) await verifier.verifyAccessToken(token);
    expect(signatureOps()).toBe(3);
  });

  it('cache: two verifiers share no entries', async () => {
    const { kit, verifier } = await setup();
    const other = await createOidcVerifier({ issuers: [{ issuer: kit.issuer, audiences: [AUDIENCE_MCP] }], allowInsecureLocalhost: true });
    const token = kit.mint();
    await verifier.verifyAccessToken(token);
    await other.verifyAccessToken(token);
    expect(signatureOps()).toBe(2);
  });
});

// ─── Option validation ───

describe('verified-token cache: options are validated at creation', () => {
  const base = (): OidcVerifierOptions => ({
    issuers: [{ issuer: 'https://issuer.test.invalid', audiences: [AUDIENCE_MCP], jwksUri: 'https://issuer.test.invalid/jwks', discovery: false }],
    fetch: vi.fn() as unknown as typeof fetch,
  });

  it.each([
    ['true', true],
    ['null', null],
    ['a number', 1_024],
    ['a string', 'on'],
    ['an array', []],
    ['an unknown key', { size: 10 }],
    ['maxEntries 0', { maxEntries: 0 }],
    ['maxEntries -1', { maxEntries: -1 }],
    ['maxEntries NaN', { maxEntries: Number.NaN }],
    ['maxEntries 1.5', { maxEntries: 1.5 }],
    ['maxEntries Infinity', { maxEntries: Number.POSITIVE_INFINITY }],
    ['maxEntries above 65 536', { maxEntries: 65_537 }],
    ['maxEntries as a string', { maxEntries: '1024' }],
    ['maxTtlMs 0', { maxTtlMs: 0 }],
    ['maxTtlMs 999', { maxTtlMs: 999 }],
    ['maxTtlMs above one hour', { maxTtlMs: 3_600_001 }],
    ['maxTtlMs 1000.5', { maxTtlMs: 1_000.5 }],
    ['maxTtlMs NaN', { maxTtlMs: Number.NaN }],
  ])('cache option: verifiedTokenCache %s is refused at creation', async (_label, value) => {
    const opts = { ...base(), verifiedTokenCache: value } as unknown as OidcVerifierOptions;
    await expect(createOidcVerifier(opts)).rejects.toThrow(/^MCPack: createOidcVerifier verifiedTokenCache/);
  });

  it('cache option: false, {}, and both inclusive bounds are accepted', async () => {
    for (const verifiedTokenCache of [
      false,
      {},
      { maxEntries: 1, maxTtlMs: 1_000 },
      { maxEntries: 65_536, maxTtlMs: 3_600_000 },
    ] as const) {
      await expect(createOidcVerifier({ ...base(), verifiedTokenCache })).resolves.toBeDefined();
    }
    expect(SIGNATURE_CACHE_BOUNDS).toEqual({
      maxEntries: { fallback: 1_024, min: 1, max: 65_536 },
      maxTtlMs: { fallback: 300_000, min: 1_000, max: 3_600_000 },
    });
  });

  it('cache option: the refusal names the option and the range', async () => {
    await expect(createOidcVerifier({ ...base(), verifiedTokenCache: { maxEntries: 0 } })).rejects.toThrow(
      'MCPack: createOidcVerifier verifiedTokenCache.maxEntries must be an integer from 1 to 65536, but it is 0.',
    );
  });

  it('SignatureCache: the constructor refuses values outside the bounds', () => {
    for (const opts of [
      { maxEntries: 0, maxTtlMs: 1_000 },
      { maxEntries: 1.5, maxTtlMs: 1_000 },
      { maxEntries: 65_537, maxTtlMs: 1_000 },
      { maxEntries: 1, maxTtlMs: 999 },
      { maxEntries: 1, maxTtlMs: 3_600_001 },
      { maxEntries: 1, maxTtlMs: Number.NaN },
    ]) {
      expect(() => new SignatureCache(opts)).toThrow(/^MCPack: SignatureCache max(Entries|TtlMs) must be an integer/);
    }
  });

  it('JwksCache: onKeysChanging must be a function, and is called when a fetch starts and when keys are replaced', async () => {
    const options = {
      jwksUri: 'https://issuer.test.invalid/jwks',
      now: () => 0,
      minRefetchIntervalMs: 1_000,
      maxAgeMs: 60_000,
      timeoutMs: 1_000,
      maxBytes: 65_536,
      allowInsecureLocalhost: false,
      algorithms: ['ES256'] as const,
    };
    const kit = new TestIssuer();
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(kit.jwks()), { headers: { 'content-type': 'application/json' } }));
    expect(() => new JwksCache({ ...options, fetch: fetchImpl as unknown as typeof fetch, onKeysChanging: 'clear' as unknown as () => void })).toThrow(
      'MCPack: JwksCache onKeysChanging must be a function.',
    );
    const changing = vi.fn();
    const cache = new JwksCache({ ...options, fetch: fetchImpl as unknown as typeof fetch, onKeysChanging: changing });
    expect(await cache.keyFor(kit.activeKid, 'ES256')).toBeDefined();
    expect(changing).toHaveBeenCalledTimes(2);
  });
});

// ─── The hit path, with entries placed directly ───

describe('verified-token cache: every check still runs on a hit', () => {
  const NOW_SECONDS = T0_SECONDS;

  /** verifyJwsCached over one kit issuer whose keyFor serves `current.key`, with a cache already holding `token`. */
  function hitHarness(kit: TestIssuer, opts: { typ?: readonly string[] } = {}) {
    const jwk = kit.jwks().keys.find((k) => k.kid === kit.activeKid)!;
    const current: { key: KeyObject | undefined } = { key: createPublicKey({ key: jwk, format: 'jwk' }) };
    const config: IssuerVerifyConfig = {
      issuer: kit.issuer,
      audiences: [AUDIENCE_MCP],
      typ: opts.typ ?? ['at+jwt', 'JWT'],
      clientIdClaims: ['client_id', 'azp'],
      scopeClaims: ['scope', 'scp'],
    };
    const jwsOptions: JwsVerifyOptions = {
      trusted: new Map([[kit.issuer, config]]),
      keyFor: async () => current.key,
      algorithms: ['ES256'],
      clockSkewSeconds: 60,
      now: () => NOW_SECONDS * 1000,
      maxTokenBytes: 16_384,
    };
    const cache = new SignatureCache({ maxEntries: 16, maxTtlMs: 3_600_000 });
    /** Place a hit for `token` under the current key, valid for an hour whatever the token says. */
    const seed = (token: string): void => cache.add(cache.digest(token), current.key!, (NOW_SECONDS + 3_600) * 1000, NOW_SECONDS * 1000);
    const run = (token: string) => verifyJwsCached(token, jwsOptions, cache);
    return { current, cache, seed, run };
  }

  it('hit path: a seeded token verifies without a signature operation (the harness works)', async () => {
    const kit = new TestIssuer();
    const { seed, run } = hitHarness(kit);
    const token = kit.mint({}, { nowSeconds: NOW_SECONDS });
    seed(token);
    signatureOps();
    expect((await run(token)).extra?.iss).toBe(kit.issuer);
    expect(signatureOps()).toBe(0);
  });

  it.each([
    ['exp', { exp: NOW_SECONDS - 61 }, 'token expired'],
    ['nbf', { nbf: NOW_SECONDS + 61 }, 'token not yet valid'],
    ['a non-numeric exp', { exp: 'soon' }, 'invalid claims'],
    ['iat', { claims: { iat: NOW_SECONDS + 61 } }, 'token not yet valid'],
    ['aud', { aud: AUDIENCE_APPROVER }, 'invalid audience'],
    ['the client ID claim type', { claims: { client_id: 7 } }, 'invalid claims'],
    ['the scope claim type', { claims: { scope: 7 } }, 'invalid claims'],
  ] as const)('hit path: %s is still checked on a hit', async (_label, change, message) => {
    const kit = new TestIssuer();
    const { seed, run } = hitHarness(kit);
    const { claims = {}, ...mint } = change as { claims?: Record<string, unknown> } & Record<string, unknown>;
    const token = kit.mint(claims, { nowSeconds: NOW_SECONDS, ...mint });
    seed(token);
    signatureOps();
    await expectRefusal(run(token), message);
    expect(signatureOps()).toBe(0); // refused on the hit path
  });

  it('hit path: the header typ is still checked on a hit', async () => {
    const kit = new TestIssuer();
    const { seed, run } = hitHarness(kit, { typ: ['at+jwt'] });
    const token = kit.mint({}, { nowSeconds: NOW_SECONDS, header: { typ: 'JWT' } });
    seed(token);
    await expectRefusal(run(token), 'unsupported token type');
  });

  it('hit path: an entry for another key object is not a hit; the signature is computed against the current key', async () => {
    const kit = new TestIssuer();
    const { current, seed, run } = hitHarness(kit);
    const token = kit.mint({}, { nowSeconds: NOW_SECONDS });
    seed(token);
    // The kid now names a different key (a rotation that reused the kid).
    const other = new TestIssuer();
    current.key = createPublicKey({ key: other.jwks().keys[0]!, format: 'jwk' });
    signatureOps();
    await expectRefusal(run(token), 'invalid signature');
    expect(signatureOps()).toBe(1);
  });

  it('hit path: with no key for the kid now, there is no hit', async () => {
    const kit = new TestIssuer();
    const { current, seed, run } = hitHarness(kit);
    const token = kit.mint({}, { nowSeconds: NOW_SECONDS });
    seed(token);
    current.key = undefined;
    await expectRefusal(run(token), 'unknown signing key');
  });

  it('hit path: an expired entry is not a hit, and is dropped', async () => {
    const kit = new TestIssuer();
    const { cache, current, run } = hitHarness(kit);
    const token = kit.mint({}, { nowSeconds: NOW_SECONDS });
    cache.add(cache.digest(token), current.key!, NOW_SECONDS * 1000, (NOW_SECONDS - 10) * 1000);
    expect(cache.size).toBe(1);
    signatureOps();
    await run(token); // valid token: verified in full, then cached again
    expect(signatureOps()).toBe(1);
    expect(cache.size).toBe(1);
  });
});

// ─── SignatureCache internals ───

describe('SignatureCache', () => {
  const key = createPublicKey({ key: new TestIssuer().jwks().keys[0]!, format: 'jwk' });

  it('SignatureCache: entries are keyed by an HMAC of the token, never the token; instances use different HMAC keys', () => {
    const token = new TestIssuer().mint();
    const cache = new SignatureCache({ maxEntries: 4, maxTtlMs: 60_000 });
    const digest = cache.digest(token);
    expect(digest).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(cache.digest(token)).toBe(digest);
    expect(new SignatureCache({ maxEntries: 4, maxTtlMs: 60_000 }).digest(token)).not.toBe(digest);
    cache.add(digest, key, 2_000_000, 1_000_000);
    expect(cache.digests()).toEqual([digest]);
    for (const part of [token, ...token.split('.')]) expect(JSON.stringify(cache.digests())).not.toContain(part);
    // The cache's only own state is private; nothing token-shaped is reachable from the object.
    expect(Object.keys(cache)).toEqual([]);
  });

  it('SignatureCache: expiry is the earlier of the token exp and insertion plus maxTtlMs; an already-past expiry adds nothing', () => {
    const cache = new SignatureCache({ maxEntries: 4, maxTtlMs: 1_000 });
    cache.add('ttl', key, 10_000, 0);
    expect(cache.hit('ttl', key, 999)).toBe(true);
    expect(cache.hit('ttl', key, 1_000)).toBe(false);
    cache.add('exp', key, 500, 0);
    expect(cache.hit('exp', key, 499)).toBe(true);
    expect(cache.hit('exp', key, 500)).toBe(false);
    cache.add('past', key, 100, 100);
    expect(cache.size).toBe(0);
  });

  it('SignatureCache: maxEntries evicts in insertion order; re-adding moves an entry to the end; clear empties it', () => {
    const cache = new SignatureCache({ maxEntries: 2, maxTtlMs: 60_000 });
    cache.add('a', key, 1e12, 0);
    cache.add('b', key, 1e12, 0);
    cache.add('a', key, 1e12, 0);
    cache.add('c', key, 1e12, 0);
    expect(cache.digests()).toEqual(['a', 'c']);
    expect(cache.size).toBe(2);
    cache.clear();
    expect(cache.size).toBe(0);
  });

  it('SignatureCache: a full cache evicts its oldest 1/16 (at least one) in one batch, oldest first, and never exceeds maxEntries (QA-1715-M1)', () => {
    const cache = new SignatureCache({ maxEntries: 64, maxTtlMs: 60_000 });
    const names = Array.from({ length: 200 }, (_, i) => `e${i}`);
    for (const name of names.slice(0, 64)) cache.add(name, key, 1e12, 0);
    expect(cache.digests()).toEqual(names.slice(0, 64));
    cache.add(names[64]!, key, 1e12, 0); // full: e0..e3 go in one batch of 64 / 16
    expect(cache.digests()).toEqual(names.slice(4, 65));
    for (const name of names.slice(65, 68)) cache.add(name, key, 1e12, 0); // room left: no eviction
    expect(cache.digests()).toEqual(names.slice(4, 68));
    cache.add(names[68]!, key, 1e12, 0); // full again: e4..e7 go
    expect(cache.digests()).toEqual(names.slice(8, 69));
    // Every later insert keeps the size bounded, and what is held is always the newest suffix.
    for (let i = 69; i < names.length; i++) {
      cache.add(names[i]!, key, 1e12, 0);
      expect(cache.size).toBeLessThanOrEqual(64);
      expect(cache.digests()).toEqual(names.slice(i + 1 - cache.size, i + 1));
    }
    // The batch is at least one: a cap under 16 evicts exactly one, as before.
    for (const maxEntries of [1, 15]) {
      const small = new SignatureCache({ maxEntries, maxTtlMs: 60_000 });
      for (let i = 0; i <= maxEntries; i++) small.add(`s${i}`, key, 1e12, 0);
      expect(small.size).toBe(maxEntries);
      expect(small.digests()[0]).toBe('s1');
    }
    // At the largest cap, one insert into a full cache drops 4,096 entries, the oldest ones.
    const large = new SignatureCache({ maxEntries: 65_536, maxTtlMs: 60_000 });
    for (let i = 0; i < 65_536; i++) large.add(`l${i}`, key, 1e12, 0);
    large.add('l65536', key, 1e12, 0);
    expect(large.size).toBe(65_536 - 4_096 + 1);
    const held = large.digests();
    expect(held[0]).toBe('l4096');
    expect(held.at(-1)).toBe('l65536');
  });
});
