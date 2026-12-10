/**
 * JwksCache tests IV-10, IV-11 and IV-13 (plan 17-09).
 *
 * The cache runs against the identity kit's loopback issuer server (real
 * HTTP, real redirects, outages and slow answers) or against an injected
 * `fetch` that returns crafted `Response`s. The clock is injected, so the
 * refetch interval and the maximum key age never depend on the wall clock.
 * The refetch-storm regression (prototype finding P-19, threat TM-05) is
 * tagged FU-19.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { startIssuerServer } from '../../../test/support/identity-kit.js';
import type { IssuerServer, TestIssuer } from '../../../test/support/identity-kit.js';
import { JwksCache, fetchJson } from '../src/jwks.js';
import type { JwksCacheOptions } from '../src/jwks.js';

// ─── Fixtures ───

const T0 = 1_900_000_000_000;
const MIN_REFETCH_MS = 30_000;
const MAX_AGE_MS = 600_000;
const ISSUER_LABEL = 'https://issuer.test.invalid';
const CRAFTED_URI = 'https://keys.test.invalid/jwks';

let server: IssuerServer | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
  vi.restoreAllMocks();
});

interface Clock {
  now: () => number;
  advance(ms: number): void;
}

function clock(start = T0): Clock {
  let t = start;
  return {
    now: () => t,
    advance(ms: number) {
      t += ms;
    },
  };
}

function options(overrides: Partial<JwksCacheOptions> & { jwksUri: string }): JwksCacheOptions {
  return {
    fetch: globalThis.fetch,
    now: () => T0,
    minRefetchIntervalMs: MIN_REFETCH_MS,
    maxAgeMs: MAX_AGE_MS,
    timeoutMs: 2_000,
    maxBytes: 65_536,
    allowInsecureLocalhost: true,
    algorithms: ['ES256', 'RS256'],
    issuer: ISSUER_LABEL,
    ...overrides,
  };
}

/** A loopback issuer `a` on a fresh kit server, and a cache for its JWKS with an injected clock. */
async function kitCache(overrides: Partial<JwksCacheOptions> = {}): Promise<{ kit: TestIssuer; cache: JwksCache; clock: Clock }> {
  server = await startIssuerServer();
  const kit = server.addIssuer('a');
  const c = clock();
  const cache = new JwksCache(options({ jwksUri: `${kit.issuer}/jwks`, now: c.now, ...overrides }));
  return { kit, cache, clock: c };
}

function silenceWarnings(): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(console, 'warn').mockImplementation(() => undefined);
}

/** A `fetch` that answers every request with `make()`. */
function fetchAnswering(make: () => Response | Promise<Response>): typeof fetch & ReturnType<typeof vi.fn> {
  return vi.fn(async () => make()) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers as Record<string, string> | undefined) },
  });
}

function craftedCache(fetchImpl: typeof fetch, overrides: Partial<JwksCacheOptions> = {}): JwksCache {
  return new JwksCache(options({ jwksUri: CRAFTED_URI, fetch: fetchImpl, ...overrides }));
}

type Jwk = Record<string, unknown>;

function ecJwk(kid: string, extra: Jwk = {}, curve: 'P-256' | 'P-384' = 'P-256'): Jwk {
  const { publicKey } = generateKeyPairSync('ec', { namedCurve: curve });
  return { ...publicKey.export({ format: 'jwk' }), kid, ...extra };
}

function rsaJwk(kid: string, bits = 2048, extra: Jwk = {}): Jwk {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: bits });
  return { ...publicKey.export({ format: 'jwk' }), kid, ...extra };
}

/**
 * An RSA JWK with a random modulus of exactly `bits` bits and exponent `e`
 * (base64url; default 65537). Not a real key pair; import only checks the format.
 */
function syntheticRsaJwk(kid: string, bits: number, e = 'AQAB'): Jwk {
  const bytes = randomBytes(Math.ceil(bits / 8));
  const topBits = bits % 8 === 0 ? 8 : bits % 8;
  bytes[0] = (bytes[0]! & ((1 << topBits) - 1)) | (1 << (topBits - 1));
  bytes[bytes.length - 1]! |= 1;
  return { kty: 'RSA', n: bytes.toString('base64url'), e, kid };
}

async function keyAfterLoad(jwks: unknown[], kid: string, alg: 'ES256' | 'RS256' = 'ES256'): Promise<KeyObject | undefined> {
  return craftedCache(fetchAnswering(() => jsonResponse({ keys: jwks }))).keyFor(kid, alg);
}

/** Assert exactly one diagnostic line naming the issuer and the failure, without response content. */
function expectOneDiagnostic(warn: ReturnType<typeof vi.spyOn>, failure: RegExp, forbidden: readonly string[] = []): void {
  expect(warn).toHaveBeenCalledTimes(1);
  const line = String(warn.mock.calls[0]?.[0]);
  expect(line).toMatch(/^MCPack: OIDC key set refresh failed for issuer "https:\/\/issuer\.test\.invalid"/);
  expect(line).toMatch(failure);
  for (const text of forbidden) expect(line).not.toContain(text);
}

// ─── IV-10: refetch storm (FU-19) ───

describe('IV-10: single flight and minimum refetch interval', () => {
  it('IV-10: 50 concurrent misses for one kid share exactly one JWKS fetch (FU-19)', async () => {
    const { kit, cache } = await kitCache();
    server!.setJwksDelayMs(50);
    const keys = await Promise.all(Array.from({ length: 50 }, () => cache.keyFor(kit.activeKid, 'ES256')));
    expect(server!.counts('a').jwks).toBe(1);
    expect(cache.fetchCount).toBe(1);
    for (const key of keys) expect(key?.asymmetricKeyType).toBe('ec');
  });

  it('IV-10: 50 concurrent unknown kids cause exactly one JWKS fetch (FU-19)', async () => {
    const { cache } = await kitCache();
    server!.setJwksDelayMs(50);
    const keys = await Promise.all(Array.from({ length: 50 }, () => cache.keyFor(`k-${randomUUID()}`, 'ES256')));
    expect(server!.counts('a').jwks).toBe(1);
    expect(keys.every((key) => key === undefined)).toBe(true);
  });

  it('IV-10: an unknown kid inside the minimum interval is refused without a fetch; after it, one fetch (FU-19)', async () => {
    const { kit, cache, clock: c } = await kitCache();
    expect(await cache.keyFor(kit.activeKid, 'ES256')).toBeDefined();
    expect(server!.counts('a').jwks).toBe(1);

    expect(await cache.keyFor('k-unknown', 'ES256')).toBeUndefined();
    c.advance(MIN_REFETCH_MS - 1);
    expect(await cache.keyFor('k-unknown-2', 'ES256')).toBeUndefined();
    expect(server!.counts('a').jwks).toBe(1);

    c.advance(1);
    expect(await cache.keyFor('k-unknown-3', 'ES256')).toBeUndefined();
    expect(server!.counts('a').jwks).toBe(2);
    expect(await cache.keyFor('k-unknown-4', 'ES256')).toBeUndefined();
    expect(server!.counts('a').jwks).toBe(2);
  });

  it('IV-10: a steady stream of unknown kids fetches at most once per interval (FU-19)', async () => {
    const { cache, clock: c } = await kitCache();
    for (let second = 0; second < 200; second += 1) {
      expect(await cache.keyFor(`k-${second}`, 'ES256')).toBeUndefined();
      c.advance(1_000);
    }
    // Fetches at t = 0, 30, 60, ..., 180 s.
    expect(server!.counts('a').jwks).toBe(7);
    expect(cache.fetchCount).toBe(7);
  });

  it('IV-10: a failed fetch also starts the interval, so an outage cannot be turned into a storm (FU-19)', async () => {
    const warn = silenceWarnings();
    const fetchImpl = fetchAnswering(() => new Response('down', { status: 503 }));
    const c = clock();
    const cache = craftedCache(fetchImpl, { now: c.now });
    await Promise.all(Array.from({ length: 50 }, () => cache.keyFor('k-1', 'ES256')));
    for (let i = 0; i < 20; i += 1) await cache.keyFor(`k-${i}`, 'ES256');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    c.advance(MIN_REFETCH_MS);
    await cache.keyFor('k-1', 'ES256');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

// ─── IV-11: rotation and maximum age ───

describe('IV-11: rotation and maximum key age', () => {
  it('IV-11: a known kid within the maximum age is served without a fetch', async () => {
    const { kit, cache, clock: c } = await kitCache();
    const first = await cache.keyFor(kit.activeKid, 'ES256');
    c.advance(MAX_AGE_MS - 1);
    expect(await cache.keyFor(kit.activeKid, 'ES256')).toBe(first);
    expect(server!.counts('a').jwks).toBe(1);
  });

  it('IV-11: a rotated key is fetched and accepted once the interval has passed', async () => {
    const { kit, cache, clock: c } = await kitCache();
    await cache.keyFor(kit.activeKid, 'ES256');
    const rotated = kit.rotate();
    expect(await cache.keyFor(rotated, 'ES256')).toBeUndefined(); // inside the interval: no fetch
    expect(server!.counts('a').jwks).toBe(1);
    c.advance(MIN_REFETCH_MS);
    expect((await cache.keyFor(rotated, 'ES256'))?.asymmetricKeyType).toBe('ec');
    expect(server!.counts('a').jwks).toBe(2);
  });

  it('IV-11: a retired key is refused once the maximum age has passed', async () => {
    const { kit, cache, clock: c } = await kitCache();
    const old = kit.activeKid;
    expect(await cache.keyFor(old, 'ES256')).toBeDefined();
    const rotated = kit.rotate();
    kit.retire(old);
    c.advance(MAX_AGE_MS - 1);
    expect(await cache.keyFor(old, 'ES256')).toBeDefined(); // still inside the maximum age
    c.advance(1);
    expect(await cache.keyFor(old, 'ES256')).toBeUndefined();
    expect(await cache.keyFor(rotated, 'ES256')).toBeDefined();
    expect(server!.counts('a').jwks).toBe(2);
  });

  it('IV-11: keys older than the maximum age are never served, even when the refresh fails', async () => {
    const warn = silenceWarnings();
    const { kit, cache, clock: c } = await kitCache();
    expect(await cache.keyFor(kit.activeKid, 'ES256')).toBeDefined();
    c.advance(MAX_AGE_MS);
    server!.setUnreachable(true);
    expect(await cache.keyFor(kit.activeKid, 'ES256')).toBeUndefined();
    expect(await cache.keyFor(kit.activeKid, 'ES256')).toBeUndefined(); // inside the interval after the failure
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('IV-11: a failed refresh keeps the loaded keys until they reach the maximum age', async () => {
    const warn = silenceWarnings();
    const { kit, cache, clock: c } = await kitCache();
    expect(await cache.keyFor(kit.activeKid, 'ES256')).toBeDefined();
    c.advance(MIN_REFETCH_MS);
    server!.setUnreachable(true);
    expect(await cache.keyFor('k-unknown', 'ES256')).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(await cache.keyFor(kit.activeKid, 'ES256')).toBeDefined();
  });
});

describe('IV-11: the key set’s age against the clocks (fix/19-iv14)', () => {
  it('IV-11: a backward step of the system clock cannot keep a retired key: ages count on the monotonic clock too (R1)', async () => {
    let monotonic = 0;
    const { kit, cache, clock: c } = await kitCache({ monotonic: () => monotonic });
    const old = kit.activeKid;
    expect(await cache.keyFor(old, 'ES256')).toBeDefined();
    const rotated = kit.rotate();
    kit.retire(old);
    c.advance(-2_600); // WSL2's time sync steps the system clock back
    c.advance(MAX_AGE_MS + 1_000);
    monotonic += MAX_AGE_MS + 1_000;
    // The system clock says 598.4 s since the load, the monotonic clock 601 s: past the maximum age.
    expect(await cache.keyFor(old, 'ES256')).toBeUndefined();
    expect(await cache.keyFor(rotated, 'ES256')).toBeDefined();
    expect(server!.counts('a').jwks).toBe(2);
  });

  it('IV-11: the system clock never goes backwards in the cache: a step back after a failed refresh brings no stale key back (R1)', async () => {
    const warn = silenceWarnings();
    const { kit, cache, clock: c } = await kitCache({ monotonic: () => 0 });
    expect(await cache.keyFor(kit.activeKid, 'ES256')).toBeDefined();
    c.advance(MAX_AGE_MS);
    server!.setUnreachable(true);
    expect(await cache.keyFor(kit.activeKid, 'ES256')).toBeUndefined(); // past the maximum age, and the refresh fails
    c.advance(-100_000); // the system clock steps back below the maximum age
    expect(await cache.keyFor(kit.activeKid, 'ES256')).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('IV-11: a key set’s age counts from the start of its fetch, not its end (R2)', async () => {
    let gate: Promise<void> | undefined;
    const held = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const response = await globalThis.fetch(input, init);
      if (gate !== undefined) await gate;
      return response;
    }) as typeof fetch;
    const { kit, cache, clock: c } = await kitCache({ fetch: held, monotonic: () => 0 });
    let release!: () => void;
    gate = new Promise<void>((done) => (release = done));
    const pending = cache.keyFor(kit.activeKid, 'ES256'); // the fetch starts now, at T0
    c.advance(4_000); // and takes 4 s
    gate = undefined;
    release();
    expect(await pending).toBeDefined();
    c.advance(MAX_AGE_MS - 4_000); // one maximum age from the fetch's start, 596 s from its end
    expect(await cache.keyFor(kit.activeKid, 'ES256')).toBeDefined(); // refetched: the key is still published
    expect(server!.counts('a').jwks).toBe(2);
  });

  it('IV-11: monotonic, when given, must be a function', () => {
    expect(() => new JwksCache(options({ jwksUri: CRAFTED_URI, monotonic: 5 as unknown as () => number }))).toThrow(
      /^MCPack: JwksCache monotonic must be a function\.$/,
    );
  });
});

// ─── IV-13: hardened fetch ───

describe('IV-13: JWKS URL and fetch hardening', () => {
  it.each([
    ['http: on a non-loopback host, even with the loopback switch', 'http://keys.test.invalid/jwks', true],
    ['http: on loopback without the switch', 'http://127.0.0.1:8443/jwks', false],
    ['credentials in the URL', 'https://user:pass@keys.test.invalid/jwks', true],
    ['a fragment', 'https://keys.test.invalid/jwks#keys', true],
    ['another scheme', 'ftp://keys.test.invalid/jwks', true],
    ['not a URL', 'keys.test.invalid/jwks', true],
    ['a space', 'https://keys.test.invalid/my jwks', true],
  ])('IV-13: a JWKS URL with %s is refused at construction', (_label, jwksUri, allowInsecureLocalhost) => {
    expect(() => new JwksCache(options({ jwksUri, allowInsecureLocalhost }))).toThrow(/^MCPack: /);
  });

  it.each([
    ['https:', 'https://keys.test.invalid/jwks', false],
    ['https: with a query', 'https://keys.test.invalid/jwks?tenant=a', false],
    ['http: on 127.0.0.1 with the switch', 'http://127.0.0.1:8443/jwks', true],
    ['http: on localhost with the switch', 'http://localhost:8443/jwks', true],
    ['http: on [::1] with the switch', 'http://[::1]:8443/jwks', true],
  ])('IV-13: a JWKS URL on %s is accepted, and nothing is fetched at construction', (_label, jwksUri, allowInsecureLocalhost) => {
    const fetchImpl = fetchAnswering(() => jsonResponse({ keys: [] }));
    const cache = new JwksCache(options({ jwksUri, allowInsecureLocalhost, fetch: fetchImpl }));
    expect(cache.fetchCount).toBe(0);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ['minRefetchIntervalMs', { minRefetchIntervalMs: 0 }],
    ['maxAgeMs', { maxAgeMs: Number.NaN }],
    ['timeoutMs', { timeoutMs: -1 }],
    ['maxBytes', { maxBytes: 1.5 }],
    ['algorithms', { algorithms: 'ES256' as unknown as JwksCacheOptions['algorithms'] }],
    ['fetch', { fetch: undefined as unknown as typeof fetch }],
    ['now', { now: 42 as unknown as () => number }],
    ['allowInsecureLocalhost', { allowInsecureLocalhost: 'yes' as unknown as boolean }],
  ])('IV-13: an invalid %s is refused at construction', (_label, override) => {
    expect(() => new JwksCache(options({ jwksUri: CRAFTED_URI, ...override }))).toThrow(/^MCPack: /);
  });

  it('IV-13: a redirect is refused, not followed', async () => {
    const warn = silenceWarnings();
    const { kit, cache } = await kitCache();
    server!.setResponseOverride('a', 'redirect');
    expect(await cache.keyFor(kit.activeKid, 'ES256')).toBeUndefined();
    expect(server!.counts('a').jwks).toBe(1); // the redirect target was never requested
    expectOneDiagnostic(warn, /\(fetch: redirect refused\)/);
  });

  it('IV-13: a fetch implementation that followed a redirect anyway is refused', async () => {
    const warn = silenceWarnings();
    const cache = craftedCache(
      fetchAnswering(() => {
        const response = jsonResponse({ keys: [ecJwk('k-1')] });
        Object.defineProperty(response, 'redirected', { value: true });
        return response;
      }),
    );
    expect(await cache.keyFor('k-1', 'ES256')).toBeUndefined();
    expectOneDiagnostic(warn, /\(fetch: redirect refused\)/);
  });

  it('IV-13: a body over the size cap is refused (streamed, no Content-Length)', async () => {
    const warn = silenceWarnings();
    const { kit, cache } = await kitCache();
    server!.setResponseOverride('a', 'oversize');
    expect(await cache.keyFor(kit.activeKid, 'ES256')).toBeUndefined();
    expectOneDiagnostic(warn, /\(response: body larger than 65536 bytes\)/, ['xxxx']);
  });

  it('IV-13: a normal key set over a small size cap is refused', async () => {
    silenceWarnings();
    const { kit, cache } = await kitCache({ maxBytes: 64 });
    expect(await cache.keyFor(kit.activeKid, 'ES256')).toBeUndefined();
  });

  it('IV-13: a declared Content-Length over the cap is refused before the body is read', async () => {
    const warn = silenceWarnings();
    const pull = vi.fn();
    const cache = craftedCache(
      fetchAnswering(
        () =>
          new Response(new ReadableStream({ pull }, { highWaterMark: 0 }), {
            status: 200,
            headers: { 'content-type': 'application/json', 'content-length': '70000' },
          }),
      ),
    );
    expect(await cache.keyFor('k-1', 'ES256')).toBeUndefined();
    expect(pull).not.toHaveBeenCalled();
    expectOneDiagnostic(warn, /\(response: body larger than 65536 bytes\)/);
  });

  it('IV-13: a server that never answers is cut off at the timeout', async () => {
    const warn = silenceWarnings();
    const { kit, cache } = await kitCache({ timeoutMs: 150 });
    server!.setResponseOverride('a', 'slow');
    const started = Date.now();
    expect(await cache.keyFor(kit.activeKid, 'ES256')).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2_000);
    expectOneDiagnostic(warn, /\(fetch: no complete answer within 150 ms\)/);
  });

  it('IV-13: the timeout holds even when the fetch implementation ignores the abort signal', async () => {
    const warn = silenceWarnings();
    const cache = craftedCache(vi.fn(() => new Promise<Response>(() => undefined)) as unknown as typeof fetch, { timeoutMs: 100 });
    const started = Date.now();
    expect(await cache.keyFor('k-1', 'ES256')).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2_000);
    expectOneDiagnostic(warn, /\(fetch: no complete answer within 100 ms\)/);
  });

  it('IV-13: a body that stalls after the headers is cut off at the timeout', async () => {
    const warn = silenceWarnings();
    const encoder = new TextEncoder();
    const cache = craftedCache(
      fetchAnswering(
        () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(encoder.encode('{"keys":['));
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      ),
      { timeoutMs: 100 },
    );
    const started = Date.now();
    expect(await cache.keyFor('k-1', 'ES256')).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2_000);
    expectOneDiagnostic(warn, /\(fetch: no complete answer within 100 ms\)/);
  });

  it('IV-13: a body stream that errors is refused without throwing', async () => {
    const warn = silenceWarnings();
    const cache = craftedCache(
      fetchAnswering(
        () =>
          new Response(
            new ReadableStream({
              pull(controller) {
                controller.error(new Error('stream broke'));
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      ),
    );
    expect(await cache.keyFor('k-1', 'ES256')).toBeUndefined();
    expectOneDiagnostic(warn, /\(response: body could not be read\)/, ['stream broke']);
  });

  it('IV-13: a body aborted by the timeout signal is reported as a timeout', async () => {
    const warn = silenceWarnings();
    const encoder = new TextEncoder();
    const cache = craftedCache(
      vi.fn(async (_url: string, init?: RequestInit) => {
        const signal = init?.signal as AbortSignal;
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode('{"keys":['));
              signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as unknown as typeof fetch,
      { timeoutMs: 100 },
    );
    expect(await cache.keyFor('k-1', 'ES256')).toBeUndefined();
    expectOneDiagnostic(warn, /\(fetch: no complete answer within 100 ms\)/);
  });

  it('IV-13: a body whose cancel fails is still refused cleanly (oversize, and refused before reading)', async () => {
    const warn = silenceWarnings();
    const failingCancel = (chunk: Uint8Array | undefined): ReadableStream =>
      new ReadableStream({
        pull(controller) {
          if (chunk) controller.enqueue(chunk);
        },
        cancel() {
          throw new Error('cancel failed');
        },
      });
    const oversize = craftedCache(
      fetchAnswering(() => new Response(failingCancel(new Uint8Array(1024)), { headers: { 'content-type': 'application/json' } })),
      { maxBytes: 4096 },
    );
    expect(await oversize.keyFor('k-1', 'ES256')).toBeUndefined();
    const refusedEarly = craftedCache(fetchAnswering(() => new Response(failingCancel(undefined), { status: 503 })));
    expect(await refusedEarly.keyFor('k-1', 'ES256')).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(String(warn.mock.calls[0]?.[0])).toContain('(response: body larger than 4096 bytes)');
    expect(String(warn.mock.calls[1]?.[0])).toContain('(response: HTTP status 503)');
  });

  it('IV-13: a text/html answer is refused, and the diagnostic holds none of the body', async () => {
    const warn = silenceWarnings();
    const { kit, cache } = await kitCache();
    server!.setResponseOverride('a', 'not-json');
    expect(await cache.keyFor(kit.activeKid, 'ES256')).toBeUndefined();
    expectOneDiagnostic(warn, /\(response: content type is not JSON\)/, ['doctype', 'Not JSON', kit.activeKid]);
  });

  it.each([
    ['a body that is not JSON', () => new Response('{"keys":', { headers: { 'content-type': 'application/json' } }), /not valid JSON/],
    [
      'a body that is not UTF-8',
      () => new Response(new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x7d]), { headers: { 'content-type': 'application/json' } }),
      /not valid JSON/,
    ],
    [
      'a body with a byte-order mark',
      () => new Response(new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0x7d]), { headers: { 'content-type': 'application/json' } }),
      /not valid JSON/,
    ],
    ['no content type', () => new Response(new TextEncoder().encode('{"keys":[]}')), /content type is not JSON/],
    ['HTTP 500', () => new Response('oops', { status: 500, headers: { 'content-type': 'application/json' } }), /HTTP status 500/],
    ['HTTP 203', () => jsonResponse({ keys: [] }, { status: 203 }), /HTTP status 203/],
    ['an empty body', () => new Response(null, { status: 200, headers: { 'content-type': 'application/json' } }), /not valid JSON/],
    ['an object without keys', () => jsonResponse({ jwks: [] }), /not a JWK set/],
    ['keys that is not an array', () => jsonResponse({ keys: {} }), /not a JWK set/],
    ['an array', () => jsonResponse([]), /not a JWK set/],
    ['null', () => jsonResponse(null), /not a JWK set/],
  ])('IV-13: %s is refused without throwing', async (_label, make, failure) => {
    const warn = silenceWarnings();
    expect(await craftedCache(fetchAnswering(make)).keyFor('k-1', 'ES256')).toBeUndefined();
    expectOneDiagnostic(warn, failure);
  });

  it('IV-13: a cache built without an issuer label names none in its diagnostic', async () => {
    const warn = silenceWarnings();
    const cache = new JwksCache({ ...options({ jwksUri: CRAFTED_URI }), issuer: undefined, fetch: fetchAnswering(() => jsonResponse(null)) });
    expect(await cache.keyFor('k-1', 'ES256')).toBeUndefined();
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/^MCPack: OIDC key set refresh failed for issuer "\(unnamed\)"/);
  });

  it('IV-13: a 404 from the issuer server is refused', async () => {
    const warn = silenceWarnings();
    server = await startIssuerServer();
    const kit = server.addIssuer('a');
    const cache = new JwksCache(options({ jwksUri: `${kit.issuer}/missing` }));
    expect(await cache.keyFor(kit.activeKid, 'ES256')).toBeUndefined();
    expectOneDiagnostic(warn, /\(response: HTTP status 404\)/);
  });

  it('IV-13: an unreachable server is refused without throwing', async () => {
    const warn = silenceWarnings();
    const { kit, cache } = await kitCache();
    server!.setUnreachable(true);
    expect(await cache.keyFor(kit.activeKid, 'ES256')).toBeUndefined();
    expectOneDiagnostic(warn, /\(fetch: request failed \(connection or TLS\)\)/);
  });

  it('IV-13: a fetch implementation that throws, or a clock that throws, is refused without throwing', async () => {
    const warn = silenceWarnings();
    const throwing = craftedCache(
      vi.fn(() => {
        throw new TypeError('synchronous failure');
      }) as unknown as typeof fetch,
    );
    expect(await throwing.keyFor('k-1', 'ES256')).toBeUndefined();
    expectOneDiagnostic(warn, /\(fetch: request failed/, ['synchronous failure']);

    let calls = 0;
    const brokenClock = craftedCache(fetchAnswering(() => jsonResponse({ keys: [] })), {
      now: () => {
        calls += 1;
        throw new Error('clock failure');
      },
    });
    expect(await brokenClock.keyFor('k-1', 'ES256')).toBeUndefined();
    expect(calls).toBeGreaterThan(0);
  });

  it('IV-13: JSON media types with parameters and +json types are accepted', async () => {
    for (const type of ['application/json; charset=utf-8', 'application/jwk-set+json', 'Application/JSON']) {
      const jwk = ecJwk('k-1');
      const cache = craftedCache(fetchAnswering(() => jsonResponse({ keys: [jwk] }, { headers: { 'content-type': type } })));
      expect(await cache.keyFor('k-1', 'ES256'), type).toBeDefined();
    }
  });

  it('IV-13: the fetch asks for JSON, refuses redirects and carries an abort signal', async () => {
    const fetchImpl = fetchAnswering(() => jsonResponse({ keys: [] }));
    await craftedCache(fetchImpl).keyFor('k-1', 'ES256');
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(CRAFTED_URI);
    expect(init.redirect).toBe('error');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(new Headers(init.headers).get('accept')).toContain('application/json');
  });
});

// ─── QA W4-L3: memory with a drip-fed body ───
//
// The reader used to keep every chunk object until the end (about 160 bytes of
// heap per body byte with tiny chunks). It now copies each chunk into one
// buffer it owns. These tests feed one-byte chunks through a single reused
// Uint8Array and watch every Buffer.alloc, so they check facts, not heap sizes.

describe('QA W4-L3: a drip-fed body is copied into one buffer that grows geometrically', () => {
  /** A JSON document of about `bytes` bytes whose padding varies, so a corrupted copy can't parse to the same value. */
  function document(bytes: number): { text: string; pad: string } {
    const pad = Array.from({ length: bytes - 22 }, (_, i) => String.fromCharCode(97 + (i % 26))).join('');
    return { text: JSON.stringify({ keys: [], pad }), pad };
  }

  /** A response that delivers `body` one byte per read, always through the same Uint8Array object. */
  function dripResponse(body: string): { response: Response; reads: () => number } {
    const bytes = Buffer.from(body);
    const chunk = new Uint8Array(1);
    let next = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (next === bytes.length) {
            controller.close();
            return;
          }
          chunk[0] = bytes[next++]!;
          controller.enqueue(chunk);
        },
      },
      { highWaterMark: 0 },
    );
    return {
      response: new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } }),
      reads: () => next,
    };
  }

  async function allocationsDuring<T>(run: () => Promise<T>): Promise<{ result: T; sizes: number[] }> {
    const spy = vi.spyOn(Buffer, 'alloc');
    try {
      const result = await run();
      return { result, sizes: spy.mock.calls.map((call) => call[0]) };
    } finally {
      spy.mockRestore();
    }
  }

  it('W4-L3: 200 KB in one-byte chunks through one reused chunk object is read back byte for byte', async () => {
    const { text, pad } = document(200_000);
    const { response } = dripResponse(text);
    const result = await fetchJson(CRAFTED_URI, { fetch: async () => response, timeoutMs: 20_000, maxBytes: 1_048_576 });
    // A reader that kept the chunk object would now hold the last byte 200,000 times.
    expect(result.ok).toBe(true);
    expect(result.ok && (result.value as { pad: string }).pad === pad).toBe(true);
  });

  it('W4-L3: the buffer grows geometrically from 4 KiB, a handful of allocations in all, ending under twice the body', async () => {
    const { text } = document(200_000);
    const { response } = dripResponse(text);
    const { result, sizes } = await allocationsDuring(() =>
      fetchJson(CRAFTED_URI, { fetch: async () => response, timeoutMs: 20_000, maxBytes: 1_048_576 }),
    );
    expect(result.ok).toBe(true);
    expect(sizes).toEqual([4_096, 8_192, 16_384, 32_768, 65_536, 131_072, 262_144]);
    expect(sizes.at(-1)!).toBeLessThan(2 * Buffer.byteLength(text));
  });

  it('W4-L3: a drip-fed body over the cap stops at the first byte past it, never allocating past the cap', async () => {
    const maxBytes = 65_536;
    const { text } = document(100_000);
    const { response, reads } = dripResponse(text);
    const { result, sizes } = await allocationsDuring(() =>
      fetchJson(CRAFTED_URI, { fetch: async () => response, timeoutMs: 20_000, maxBytes }),
    );
    expect(result).toEqual({ ok: false, failure: 'response', outcome: `body larger than ${maxBytes} bytes` });
    expect(sizes).toEqual([4_096, 8_192, 16_384, 32_768, 65_536]);
    expect(reads()).toBe(maxBytes + 1);
  });

  it('W4-L3: a body chunk that is not bytes is refused as unreadable', async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue('{"keys":[]}');
        controller.close();
      },
    });
    const result = await fetchJson(CRAFTED_URI, {
      fetch: async () => new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } }),
      timeoutMs: 2_000,
      maxBytes: 65_536,
    });
    expect(result).toEqual({ ok: false, failure: 'response', outcome: 'body could not be read' });
  });
});

// ─── Key import ───

describe('IV-13: key import', () => {
  it('IV-13: EC and RSA signing keys are imported, with or without alg and use', async () => {
    expect((await keyAfterLoad([ecJwk('k-ec', { alg: 'ES256', use: 'sig' })], 'k-ec'))?.asymmetricKeyType).toBe('ec');
    expect((await keyAfterLoad([ecJwk('k-ec')], 'k-ec'))?.asymmetricKeyType).toBe('ec');
    expect((await keyAfterLoad([rsaJwk('k-rsa')], 'k-rsa', 'RS256'))?.asymmetricKeyType).toBe('rsa');
    expect(await keyAfterLoad([ecJwk('k-ec', { key_ops: ['verify'] })], 'k-ec')).toBeDefined();
  });

  it.each([
    ['an oct (symmetric) key', () => ({ kty: 'oct', k: randomBytes(32).toString('base64url'), kid: 'k-1', alg: 'ES256' })],
    ['use "enc"', () => ecJwk('k-1', { use: 'enc' })],
    ['key_ops without "verify"', () => ecJwk('k-1', { key_ops: ['encrypt'] })],
    ['key_ops that is not an array', () => ecJwk('k-1', { key_ops: 'verify' })],
    ['an alg for another algorithm', () => ecJwk('k-1', { alg: 'RS256' })],
    ['an alg outside the allowlist', () => ecJwk('k-1', { alg: 'HS256' })],
    ['a non-string alg', () => ecJwk('k-1', { alg: 7 })],
    ['a P-384 key for ES256', () => ecJwk('k-1', {}, 'P-384')],
    ['private key members (d)', () => {
      const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      return { ...privateKey.export({ format: 'jwk' }), kid: 'k-1' };
    }],
    ['no kid', () => {
      const { kid: _kid, ...jwk } = ecJwk('k-1');
      return jwk;
    }],
    ['a malformed key', () => ({ ...ecJwk('k-1'), x: 'not-a-coordinate' })],
    ['an unknown kty', () => ({ ...ecJwk('k-1'), kty: 'XYZ' })],
  ])('IV-13: a JWK with %s is ignored', async (_label, make) => {
    const jwk = make();
    expect(await keyAfterLoad([jwk, 'not an object', null], 'k-1')).toBeUndefined();
  });

  it('IV-13: a JWK with an empty kid is ignored', async () => {
    expect(await keyAfterLoad([ecJwk('')], '')).toBeUndefined();
  });

  it('IV-13: RSA keys under 2048 or over 8192 bits are ignored; 2048 and 8192 are accepted', async () => {
    expect(await keyAfterLoad([rsaJwk('k-1', 1024)], 'k-1', 'RS256')).toBeUndefined();
    expect(await keyAfterLoad([syntheticRsaJwk('k-1', 8193)], 'k-1', 'RS256')).toBeUndefined();
    expect(await keyAfterLoad([syntheticRsaJwk('k-1', 16_384)], 'k-1', 'RS256')).toBeUndefined();
    expect((await keyAfterLoad([syntheticRsaJwk('k-1', 8192)], 'k-1', 'RS256'))?.asymmetricKeyDetails?.modulusLength).toBe(8192);
    expect((await keyAfterLoad([syntheticRsaJwk('k-1', 2048)], 'k-1', 'RS256'))?.asymmetricKeyDetails?.modulusLength).toBe(2048);
  });

  it('IV-13: an RSA key whose public exponent is not odd, at least 3 and below 2^32 is ignored without throwing', async () => {
    // Node imports every one of these; checkKeyForAlg is what refuses them.
    const e = (value: bigint): string => {
      const hex = value.toString(16);
      return Buffer.from(hex.length % 2 === 1 ? `0${hex}` : hex, 'hex').toString('base64url');
    };
    for (const bad of [1n, 2n, 65_536n, 2n ** 32n, 2n ** 32n + 1n]) {
      const cache = craftedCache(fetchAnswering(() => jsonResponse({ keys: [syntheticRsaJwk('k-bad', 2048, e(bad)), ecJwk('k-ec')] })));
      expect(await cache.keyFor('k-bad', 'RS256'), `e = ${bad}`).toBeUndefined();
      // The rest of the key set still loads.
      expect(await cache.keyFor('k-ec', 'ES256'), `e = ${bad}`).toBeDefined();
    }
    for (const good of [3n, 65_537n, 2n ** 32n - 1n]) {
      expect(await keyAfterLoad([syntheticRsaJwk('k-1', 2048, e(good))], 'k-1', 'RS256'), `e = ${good}`).toBeDefined();
    }
  });

  it('IV-13: a kid with two usable keys for the requested algorithm is refused as ambiguous', async () => {
    expect(await keyAfterLoad([ecJwk('k-1'), ecJwk('k-1')], 'k-1')).toBeUndefined();
    // Two keys under one kid for different algorithms stay usable, one per algorithm.
    const cache = craftedCache(fetchAnswering(() => jsonResponse({ keys: [ecJwk('k-1', { alg: 'ES256' }), rsaJwk('k-1', 2048, { alg: 'RS256' })] })));
    expect((await cache.keyFor('k-1', 'ES256'))?.asymmetricKeyType).toBe('ec');
    expect((await cache.keyFor('k-1', 'RS256'))?.asymmetricKeyType).toBe('rsa');
  });

  it('IV-13: a requested algorithm outside the cache allowlist gets no key', async () => {
    const cache = craftedCache(fetchAnswering(() => jsonResponse({ keys: [ecJwk('k-1', {}, 'P-384')] })), { algorithms: ['ES256'] });
    expect(await cache.keyFor('k-1', 'ES384')).toBeUndefined();
  });

  it('IV-13: kids are looked up exactly, never through Object.prototype', async () => {
    const cache = craftedCache(fetchAnswering(() => jsonResponse({ keys: [ecJwk('k-1')] })));
    for (const kid of ['__proto__', 'constructor', 'toString', 'K-1', 'k-1 ']) expect(await cache.keyFor(kid, 'ES256')).toBeUndefined();
  });

  it('IV-13: a refresh replaces the key set, so keys the issuer removed disappear', async () => {
    const first = ecJwk('k-1');
    const second = ecJwk('k-2');
    let set: Jwk[] = [first];
    const c = clock();
    const cache = craftedCache(fetchAnswering(() => jsonResponse({ keys: set })), { now: c.now });
    expect(await cache.keyFor('k-1', 'ES256')).toBeDefined();
    set = [second];
    c.advance(MIN_REFETCH_MS);
    expect(await cache.keyFor('k-2', 'ES256')).toBeDefined();
    expect(await cache.keyFor('k-1', 'ES256')).toBeUndefined();
  });
});
