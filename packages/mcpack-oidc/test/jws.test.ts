/**
 * Token-verifier tests IV-1 to IV-9 and IV-12 for `verifyJws` (plan 17-06).
 *
 * Every token is minted per run from in-memory keys by the test identity kit
 * (`test/support/identity-kit.ts`) or by keys generated here; the repository
 * holds no recorded token. `now` is injected, so no test depends on the wall
 * clock. Prototype-verifier regressions are tagged FU-19 and the
 * multi-audience case RT-19, so `-t FU-19` / `-t RT-19` select them.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import {
  constants,
  createHmac,
  createPublicKey,
  createSecretKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify as cryptoVerify,
} from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { OAuthError, OAuthErrorCode } from '@modelcontextprotocol/server';
import {
  AUDIENCE_APPROVER,
  AUDIENCE_MCP,
  DEFAULT_ISSUER,
  TestIssuer,
  actChain,
  decodeJwt,
} from '../../../test/support/identity-kit.js';
import type { ForgeKind, MintOptions } from '../../../test/support/identity-kit.js';
import { newCanary } from '../../../test/support/canary.js';
import { MAX_RSA_BITS, checkKeyForAlg, verifyJws } from '../src/jws.js';
import type { IssuerVerifyConfig, JwsAlgorithm, JwsVerifyOptions } from '../src/jws.js';

// A pass-through spy on crypto.verify, so a test can show which signatures
// the verifier refuses before node:crypto ever sees them. Behaviour is unchanged.
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return { ...actual, verify: vi.fn(actual.verify) };
});

// ─── Fixtures ───

const NOW_S = 1_900_000_000;
const SKEW_S = 60;
const MAX_TOKEN_BYTES = 16 * 1024;
const OTHER_ISSUER = 'https://other-issuer.test.invalid';
/** The `sub` of every token here; no refusal message may contain it. */
const SUB = newCanary();

/** The only refusal texts the verifier may use (an independent copy, not imported). */
const FIXED_MESSAGES: ReadonlySet<string> = new Set([
  'malformed token',
  'unsupported algorithm',
  'unsupported token type',
  'untrusted issuer',
  'unknown signing key',
  'signing key does not fit the algorithm',
  'invalid signature',
  'token expired',
  'token not yet valid',
  'invalid claims',
  'invalid audience',
  'token verification failed',
]);

type KeyFor = JwsVerifyOptions['keyFor'];

interface Harness {
  opts: JwsVerifyOptions;
  keyFor: Mock<KeyFor>;
  addKey(issuer: string, kid: string, key: KeyObject): void;
}

interface HarnessOptions {
  /** Issuers whose published keys `keyFor` serves; each also gets a default configuration. */
  issuers?: readonly TestIssuer[];
  /** Replaces the default per-issuer configurations. */
  configs?: readonly IssuerVerifyConfig[];
  /** May hold names outside `JwsAlgorithm`, to prove the verifier ignores them. */
  algorithms?: readonly string[];
  clockSkewSeconds?: number;
  maxTokenBytes?: number;
  nowSeconds?: number;
}

function issuerConfig(issuer: string, overrides: Partial<IssuerVerifyConfig> = {}): IssuerVerifyConfig {
  return {
    issuer,
    audiences: [AUDIENCE_MCP],
    typ: ['at+jwt', 'JWT'],
    clientIdClaims: ['client_id', 'azp'],
    scopeClaims: ['scope', 'scp'],
    ...overrides,
  };
}

/** Verifier options whose `keyFor` serves the given issuers' JWKS (imported with `createPublicKey`). */
function harness(o: HarnessOptions = {}): Harness {
  const issuers = o.issuers ?? [];
  const keys = new Map<string, Map<string, KeyObject>>();
  const addKey = (issuer: string, kid: string, key: KeyObject): void => {
    let byKid = keys.get(issuer);
    if (!byKid) keys.set(issuer, (byKid = new Map()));
    byKid.set(kid, key);
  };
  for (const issuer of issuers) {
    for (const jwk of issuer.jwks().keys) addKey(issuer.issuer, jwk.kid, createPublicKey({ key: jwk, format: 'jwk' }));
  }
  const configs = o.configs ?? issuers.map((i) => issuerConfig(i.issuer));
  const keyFor = vi.fn<KeyFor>(async (issuer, kid) => keys.get(issuer)?.get(kid));
  const nowSeconds = o.nowSeconds ?? NOW_S;
  return {
    keyFor,
    addKey,
    opts: {
      trusted: new Map(configs.map((c) => [c.issuer, c])),
      keyFor,
      algorithms: (o.algorithms ?? ['ES256', 'RS256']) as readonly JwsAlgorithm[],
      clockSkewSeconds: o.clockSkewSeconds ?? SKEW_S,
      now: () => nowSeconds * 1000,
      maxTokenBytes: o.maxTokenBytes ?? MAX_TOKEN_BYTES,
    },
  };
}

function b64u(data: Buffer | string): string {
  return Buffer.from(data).toString('base64url');
}

function seg(value: unknown): string {
  return b64u(JSON.stringify(value));
}

/** Default claims for hand-signed tokens (same as the kit's `mint`, with `sub: SUB`). */
function claims(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: DEFAULT_ISSUER,
    sub: SUB,
    client_id: 'app-a',
    scope: 'mcp',
    aud: AUDIENCE_MCP,
    iat: NOW_S,
    nbf: NOW_S,
    exp: NOW_S + 300,
    ...extra,
  };
}

function mint(kit: TestIssuer, extra: Record<string, unknown> = {}, opts: MintOptions = {}): string {
  return kit.mint({ sub: SUB, ...extra }, { nowSeconds: NOW_S, ...opts });
}

function forge(kit: TestIssuer, kind: ForgeKind, extra: Record<string, unknown> = {}, opts: MintOptions = {}): string {
  return kit.forge(kind, { sub: SUB, ...extra }, { nowSeconds: NOW_S, ...opts });
}

/** The header segment the kit would produce for its active key. */
function kitHeader(kit: TestIssuer, overrides: Record<string, unknown> = {}): string {
  const alg = kit.jwks().keys.find((k) => k.kid === kit.activeKid)?.alg;
  return seg({ alg, typ: 'at+jwt', kid: kit.activeKid, ...overrides });
}

/** A JWS signature as RFC 7518 defines it for each algorithm. */
function jwsSign(alg: JwsAlgorithm, key: KeyObject, input: string, pssSaltLength = 32): Buffer {
  const data = Buffer.from(input);
  switch (alg) {
    case 'ES256':
      return sign('sha256', data, { key, dsaEncoding: 'ieee-p1363' });
    case 'ES384':
      return sign('sha384', data, { key, dsaEncoding: 'ieee-p1363' });
    case 'RS256':
      return sign('sha256', data, key);
    case 'PS256':
      return sign('sha256', data, { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: pssSaltLength });
    case 'EdDSA':
      return sign(null, data, key);
  }
}

function compact(header: unknown, payload: unknown, signer: (input: string) => Buffer): string {
  const input = `${seg(header)}.${seg(payload)}`;
  return `${input}.${b64u(signer(input))}`;
}

/** Replace a token's signature segment with `bytes`. */
function withSignature(token: string, bytes: Buffer): string {
  const [h, p] = token.split('.');
  return `${h}.${p}.${b64u(bytes)}`;
}

/**
 * Assert a clean refusal: an `OAuthError` (never a `TypeError` or other raw
 * error) with code `invalid_token`, the expected text from the fixed set, and
 * no claim value (the token's `sub`) in the message or the OAuth response body.
 */
/** A non-negative integer as unpadded base64url, big-endian, without leading zero bytes. */
function base64urlInt(value: bigint): string {
  let hex = value.toString(16);
  if (hex.length % 2 === 1) hex = `0${hex}`;
  return Buffer.from(hex, 'hex').toString('base64url');
}

/**
 * An RSA public key with a random odd modulus of exactly `bits` bits and
 * public exponent `e`. Not a real key pair (there is no private key), but
 * Node imports it, so it stands in for keys too slow to generate (8192 bits
 * takes several seconds) or that a generator refuses to make (even or huge e).
 */
function syntheticRsaKey(bits: number, e = 65_537n): KeyObject {
  const bytes = randomBytes(Math.ceil(bits / 8));
  const topBits = bits % 8 === 0 ? 8 : bits % 8;
  bytes[0] = (bytes[0]! & ((1 << topBits) - 1)) | (1 << (topBits - 1));
  bytes[bytes.length - 1]! |= 1;
  return createPublicKey({ key: { kty: 'RSA', n: bytes.toString('base64url'), e: base64urlInt(e) }, format: 'jwk' });
}

async function expectRefusal(pending: Promise<unknown>, message: string): Promise<void> {
  let caught: unknown;
  try {
    await pending;
  } catch (error) {
    caught = error;
  }
  expect(caught, 'expected the token to be refused').toBeInstanceOf(OAuthError);
  expect(caught).not.toBeInstanceOf(TypeError);
  const error = caught as OAuthError;
  expect(error.code).toBe(OAuthErrorCode.InvalidToken);
  expect(FIXED_MESSAGES.has(error.message), `"${error.message}" is not a fixed refusal text`).toBe(true);
  expect(error.message).toBe(message);
  expect(error.message).not.toContain(SUB);
  expect(JSON.stringify(error.toResponseObject())).not.toContain(SUB);
}

afterEach(() => {
  vi.restoreAllMocks();
});

// ─── IV-1: valid tokens and the AuthInfo contract ───

describe('IV-1: AuthInfo contract', () => {
  it('IV-1: a valid ES256 token returns the AuthInfo contract', async () => {
    const kit = new TestIssuer();
    const act = actChain(2);
    const token = mint(kit, { act, scope: 'mcp tools:read' });
    const h = harness({ issuers: [kit], configs: [issuerConfig(kit.issuer, { tenantClaim: 'tid' })] });

    const info = await verifyJws(token, h.opts);

    const { payload } = decodeJwt(token);
    expect(info).toEqual({
      token,
      clientId: 'app-a',
      scopes: ['mcp', 'tools:read'],
      expiresAt: NOW_S + 300,
      resource: expect.any(URL),
      extra: { iss: kit.issuer, sub: SUB, act, aud: AUDIENCE_MCP, tenant: 'tenant-1', claims: payload },
    });
    expect(info.resource?.href).toBe(AUDIENCE_MCP);
    expect(Object.isFrozen(info.extra?.claims)).toBe(true);
    expect(h.keyFor.mock.calls).toEqual([[kit.issuer, kit.activeKid, 'ES256']]);
  });

  it('IV-1: scopes come from a scp array when there is no scope claim', async () => {
    const kit = new TestIssuer();
    const token = mint(kit, { scp: ['files.read', 'files.write'] }, { omit: ['scope'] });
    const info = await verifyJws(token, harness({ issuers: [kit] }).opts);
    expect(info.scopes).toEqual(['files.read', 'files.write']);
  });

  it('IV-1: scopes come from a space-separated scp string, ignoring empty entries', async () => {
    const kit = new TestIssuer();
    const token = mint(kit, { scp: ' a  b c ' }, { omit: ['scope'] });
    const info = await verifyJws(token, harness({ issuers: [kit] }).opts);
    expect(info.scopes).toEqual(['a', 'b', 'c']);
  });

  it('IV-1: the first configured scope claim wins', async () => {
    const kit = new TestIssuer();
    const token = mint(kit, { scope: 'first', scp: ['second'] });
    const info = await verifyJws(token, harness({ issuers: [kit] }).opts);
    expect(info.scopes).toEqual(['first']);
  });

  it('IV-1: clientId falls back to azp, then to an empty string; scopes default to none', async () => {
    const kit = new TestIssuer();
    const h = harness({ issuers: [kit] });
    const azp = await verifyJws(mint(kit, { azp: 'app-b' }, { omit: ['client_id'] }), h.opts);
    expect(azp.clientId).toBe('app-b');
    const bare = await verifyJws(mint(kit, {}, { omit: ['client_id', 'scope'] }), h.opts);
    expect(bare.clientId).toBe('');
    expect(bare.scopes).toEqual([]);
  });

  it('IV-1: extra.tenant is present only when a tenant claim is configured', async () => {
    const kit = new TestIssuer();
    const without = await verifyJws(mint(kit), harness({ issuers: [kit] }).opts);
    expect(Object.hasOwn(without.extra ?? {}, 'tenant')).toBe(false);
    const configured = harness({ issuers: [kit], configs: [issuerConfig(kit.issuer, { tenantClaim: 'org' })] });
    const missing = await verifyJws(mint(kit), configured.opts);
    expect(Object.hasOwn(missing.extra ?? {}, 'tenant')).toBe(true);
    expect(missing.extra?.tenant).toBeUndefined();
  });

  it('IV-1: claim lookups read own properties only, never Object.prototype', async () => {
    const kit = new TestIssuer();
    const h = harness({
      issuers: [kit],
      configs: [
        issuerConfig(kit.issuer, {
          tenantClaim: 'constructor',
          clientIdClaims: ['toString', 'client_id'],
          scopeClaims: ['valueOf', 'scope'],
        }),
      ],
    });
    const info = await verifyJws(mint(kit), h.opts);
    expect(info.clientId).toBe('app-a');
    expect(info.scopes).toEqual(['mcp']);
    expect(info.extra?.tenant).toBeUndefined();
  });

  it('IV-1: extra.claims is a frozen copy; a __proto__ claim stays a plain own property', async () => {
    const kit = new TestIssuer();
    const payloadSegment = b64u(
      `{"__proto__":{"polluted":true},${JSON.stringify(claims()).slice(1)}`,
    );
    const token = kit.signSegments(kitHeader(kit), payloadSegment);
    const info = await verifyJws(token, harness({ issuers: [kit] }).opts);
    const copy = info.extra?.claims as Record<string, unknown>;
    expect(Object.isFrozen(copy)).toBe(true);
    expect(Object.getPrototypeOf(copy)).toBe(Object.prototype);
    expect(Object.hasOwn(copy, '__proto__')).toBe(true);
    expect((copy as { polluted?: unknown }).polluted).toBeUndefined();
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
  });
});

// ─── IV-2: algorithm allowlist ───

describe('IV-2: algorithm allowlist', () => {
  it('IV-2: RS256 is accepted when allowlisted', async () => {
    const kit = new TestIssuer({ alg: 'RS256' });
    const h = harness({ issuers: [kit], algorithms: ['RS256'] });
    const info = await verifyJws(mint(kit), h.opts);
    expect(info.extra?.sub).toBe(SUB);
    expect(h.keyFor.mock.calls).toEqual([[kit.issuer, kit.activeKid, 'RS256']]);
  });

  it('IV-2: a token whose alg is not allowlisted is refused before any key lookup', async () => {
    const rsa = new TestIssuer({ alg: 'RS256' });
    const onlyEs = harness({ issuers: [rsa], algorithms: ['ES256'] });
    await expectRefusal(verifyJws(mint(rsa), onlyEs.opts), 'unsupported algorithm');
    expect(onlyEs.keyFor).not.toHaveBeenCalled();

    const ec = new TestIssuer();
    const onlyRs = harness({ issuers: [ec], algorithms: ['RS256'] });
    await expectRefusal(verifyJws(mint(ec), onlyRs.opts), 'unsupported algorithm');
    expect(onlyRs.keyFor).not.toHaveBeenCalled();
  });

  const extraAlgorithms: ReadonlyArray<{ alg: JwsAlgorithm; label: string; pair: () => { privateKey: KeyObject; publicKey: KeyObject } }> = [
    { alg: 'ES384', label: 'P-384', pair: () => generateKeyPairSync('ec', { namedCurve: 'P-384' }) },
    { alg: 'PS256', label: 'RSA 2048', pair: () => generateKeyPairSync('rsa', { modulusLength: 2048 }) },
    { alg: 'PS256', label: 'RSA-PSS 2048', pair: () => generateKeyPairSync('rsa-pss', { modulusLength: 2048 }) },
    { alg: 'EdDSA', label: 'Ed25519', pair: () => generateKeyPairSync('ed25519') },
  ];

  it.each(extraAlgorithms)('IV-2: $alg ($label key) verifies when allowlisted', async ({ alg, pair }) => {
    const { privateKey, publicKey } = pair();
    const token = compact({ alg, typ: 'at+jwt', kid: 'k-1' }, claims(), (input) => jwsSign(alg, privateKey, input));
    const h = harness({ configs: [issuerConfig(DEFAULT_ISSUER)], algorithms: [alg] });
    h.addKey(DEFAULT_ISSUER, 'k-1', publicKey);
    const info = await verifyJws(token, h.opts);
    expect(info.extra?.sub).toBe(SUB);
    expect(h.keyFor.mock.calls).toEqual([[DEFAULT_ISSUER, 'k-1', alg]]);
  });

  it.each(extraAlgorithms)('IV-2: $alg ($label key) is refused when not allowlisted', async ({ alg, pair }) => {
    const { privateKey, publicKey } = pair();
    const token = compact({ alg, typ: 'at+jwt', kid: 'k-1' }, claims(), (input) => jwsSign(alg, privateKey, input));
    const h = harness({ configs: [issuerConfig(DEFAULT_ISSUER)], algorithms: ['ES256', 'RS256'] });
    h.addKey(DEFAULT_ISSUER, 'k-1', publicKey);
    await expectRefusal(verifyJws(token, h.opts), 'unsupported algorithm');
    expect(h.keyFor).not.toHaveBeenCalled();
  });

  it('IV-2: PS256 requires the 32-byte salt RFC 7518 specifies', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const token = compact({ alg: 'PS256', typ: 'at+jwt', kid: 'k-1' }, claims(), (input) =>
      jwsSign('PS256', privateKey, input, 64),
    );
    const h = harness({ configs: [issuerConfig(DEFAULT_ISSUER)], algorithms: ['PS256'] });
    h.addKey(DEFAULT_ISSUER, 'k-1', publicKey);
    await expectRefusal(verifyJws(token, h.opts), 'invalid signature');
  });

  it('IV-2: a signature made for one RSA algorithm does not pass as the other', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const h = harness({ configs: [issuerConfig(DEFAULT_ISSUER)], algorithms: ['RS256', 'PS256'] });
    h.addKey(DEFAULT_ISSUER, 'k-1', publicKey);
    const pssAsRs = compact({ alg: 'RS256', typ: 'at+jwt', kid: 'k-1' }, claims(), (input) =>
      jwsSign('PS256', privateKey, input),
    );
    await expectRefusal(verifyJws(pssAsRs, h.opts), 'invalid signature');
    const rsAsPss = compact({ alg: 'PS256', typ: 'at+jwt', kid: 'k-1' }, claims(), (input) =>
      jwsSign('RS256', privateKey, input),
    );
    await expectRefusal(verifyJws(rsAsPss, h.opts), 'invalid signature');
  });

  it.each(['ES512', 'RS384', 'RS512', 'PS384', 'PS512', 'Ed25519', 'Ed448', 'es256', 'ES256 ', 'ESP256'])(
    'IV-2: alg %j outside the supported set is refused even when listed',
    async (alg) => {
      const kit = new TestIssuer();
      const token = mint(kit, {}, { header: { alg } });
      const h = harness({ issuers: [kit], algorithms: ['ES256', alg] });
      await expectRefusal(verifyJws(token, h.opts), 'unsupported algorithm');
      expect(h.keyFor).not.toHaveBeenCalled();
    },
  );
});

// ─── IV-3: alg none ───

describe('IV-3: alg none', () => {
  it('IV-3: an alg none token (empty signature) is refused', async () => {
    const kit = new TestIssuer();
    const h = harness({ issuers: [kit], algorithms: ['ES256', 'none'] });
    await expectRefusal(verifyJws(forge(kit, 'alg-none'), h.opts), 'malformed token');
    expect(h.keyFor).not.toHaveBeenCalled();
  });

  it.each([['none'], ['None'], ['NONE'], ['']])(
    'IV-3: alg %j with a signature segment is refused even when allowlisted',
    async (alg) => {
      const kit = new TestIssuer();
      const token = kit.signSegments(kitHeader(kit, { alg }), seg(claims()));
      const h = harness({ issuers: [kit], algorithms: ['ES256', alg] });
      await expectRefusal(verifyJws(token, h.opts), 'unsupported algorithm');
      expect(h.keyFor).not.toHaveBeenCalled();
    },
  );

  it.each([[undefined], [null], [256], [['ES256']], [{ alg: 'ES256' }]])(
    'IV-3: a missing or non-string alg (%j) is refused',
    async (alg) => {
      const kit = new TestIssuer();
      const token = kit.signSegments(kitHeader(kit, { alg }), seg(claims()));
      await expectRefusal(verifyJws(token, harness({ issuers: [kit] }).opts), 'unsupported algorithm');
    },
  );
});

// ─── IV-4: HMAC key confusion and symmetric keys ───

describe('IV-4: HMAC and symmetric keys', () => {
  it.each([['ES256'], ['RS256']] as const)(
    'IV-4: HS256 keyed with the %s public key is refused, even when HS256 is listed',
    async (alg) => {
      const kit = new TestIssuer({ alg });
      const h = harness({ issuers: [kit], algorithms: ['ES256', 'RS256', 'HS256'] });
      await expectRefusal(verifyJws(forge(kit, 'hs256-public-key'), h.opts), 'unsupported algorithm');
      expect(h.keyFor).not.toHaveBeenCalled();
    },
  );

  it.each([['HS384', 'sha384'], ['HS512', 'sha512']])('IV-4: %s keyed with the public key is refused', async (alg, hash) => {
    const kit = new TestIssuer({ alg: 'RS256' });
    const secret = createPublicKey({ key: kit.jwks().keys[0]!, format: 'jwk' }).export({ type: 'spki', format: 'pem' });
    const token = compact({ alg, typ: 'at+jwt', kid: kit.activeKid }, claims(), (input) =>
      createHmac(hash, secret).update(input).digest(),
    );
    const h = harness({ issuers: [kit], algorithms: ['RS256', alg] });
    await expectRefusal(verifyJws(token, h.opts), 'unsupported algorithm');
  });

  it('IV-4: oct (secret) keys never pass checkKeyForAlg', () => {
    const kit = new TestIssuer({ alg: 'RS256' });
    const pem = createPublicKey({ key: kit.jwks().keys[0]!, format: 'jwk' }).export({ type: 'spki', format: 'pem' });
    const secrets = [createSecretKey(Buffer.alloc(32, 7)), createSecretKey(Buffer.from(pem))];
    for (const secret of secrets) {
      for (const alg of ['ES256', 'ES384', 'RS256', 'PS256', 'EdDSA'] as const) {
        expect(checkKeyForAlg(secret, alg)).toBe(false);
      }
    }
  });

  it('IV-4: a key lookup that yields a secret key refuses the token', async () => {
    const kit = new TestIssuer();
    const h = harness({ issuers: [kit] });
    h.keyFor.mockResolvedValue(createSecretKey(Buffer.alloc(32, 7)));
    await expectRefusal(verifyJws(mint(kit), h.opts), 'signing key does not fit the algorithm');
  });
});

// ─── IV-5: key, curve, size and signature binding ───

describe('IV-5: key and signature binding', () => {
  it('IV-5: a P-384 key advertised as ES256 is refused', async () => {
    const kit = new TestIssuer({ alg: 'ES256-on-P384' });
    await expectRefusal(verifyJws(mint(kit), harness({ issuers: [kit] }).opts), 'signing key does not fit the algorithm');
  });

  it('IV-5: an RSA key under ES256 is refused', async () => {
    const kit = new TestIssuer({ alg: 'RS256' });
    const token = kit.signSegments(kitHeader(kit, { alg: 'ES256' }), seg(claims()));
    await expectRefusal(verifyJws(token, harness({ issuers: [kit] }).opts), 'signing key does not fit the algorithm');
  });

  it('IV-5: an RSA key under 2048 bits is refused', async () => {
    const kit = new TestIssuer({ alg: 'RS256-weak' });
    await expectRefusal(verifyJws(mint(kit), harness({ issuers: [kit] }).opts), 'signing key does not fit the algorithm');
  });

  it('IV-5: an RSA key over MAX_RSA_BITS from the key lookup is refused before node:crypto', async () => {
    // The key lookup bypasses the key set import cap, so checkKeyForAlg must refuse it.
    const bits = MAX_RSA_BITS + 8;
    const h = harness({ configs: [issuerConfig(DEFAULT_ISSUER)], algorithms: ['RS256', 'PS256'] });
    h.addKey(DEFAULT_ISSUER, 'k-1', syntheticRsaKey(bits));
    vi.mocked(cryptoVerify).mockClear();
    for (const alg of ['RS256', 'PS256']) {
      // A signature of the modulus length, so only the key check can refuse it.
      const token = compact({ alg, typ: 'at+jwt', kid: 'k-1' }, claims(), () => randomBytes(bits / 8));
      await expectRefusal(verifyJws(token, h.opts), 'signing key does not fit the algorithm');
    }
    expect(cryptoVerify).not.toHaveBeenCalled();
  });

  it('IV-5: an RSA key with an even public exponent from the key lookup is refused', async () => {
    const h = harness({ configs: [issuerConfig(DEFAULT_ISSUER)], algorithms: ['RS256'] });
    h.addKey(DEFAULT_ISSUER, 'k-1', syntheticRsaKey(2048, 65_536n));
    const token = compact({ alg: 'RS256', typ: 'at+jwt', kid: 'k-1' }, claims(), () => randomBytes(256));
    await expectRefusal(verifyJws(token, h.opts), 'signing key does not fit the algorithm');
  });

  it('IV-5: an RS256 token signed with an e = 3 key verifies', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicExponent: 3 });
    const token = compact({ alg: 'RS256', typ: 'at+jwt', kid: 'k-1' }, claims(), (input) => sign('sha256', Buffer.from(input), privateKey));
    const h = harness({ configs: [issuerConfig(DEFAULT_ISSUER)], algorithms: ['RS256'] });
    h.addKey(DEFAULT_ISSUER, 'k-1', publicKey);
    await expect(verifyJws(token, h.opts)).resolves.toBeDefined();
  });

  it('IV-5: a DER-encoded ES256 signature is refused', async () => {
    const kit = new TestIssuer();
    await expectRefusal(verifyJws(forge(kit, 'der-signature'), harness({ issuers: [kit] }).opts), 'invalid signature');
  });

  it('IV-5: an ES256 signature one byte short or long is refused', async () => {
    const kit = new TestIssuer();
    const h = harness({ issuers: [kit] });
    const token = mint(kit);
    const signature = decodeJwt(token).signature;
    await expectRefusal(verifyJws(withSignature(token, signature.subarray(1)), h.opts), 'invalid signature');
    await expectRefusal(verifyJws(withSignature(token, Buffer.concat([signature, Buffer.alloc(1)])), h.opts), 'invalid signature');
  });

  it('IV-5: a signature of the wrong length never reaches node:crypto', async () => {
    const ec = new TestIssuer();
    const rsa = new TestIssuer({ alg: 'RS256' });
    const h = harness({ issuers: [ec, rsa] });
    const ecToken = mint(ec);
    const rsaToken = mint(rsa);
    const ecSignature = decodeJwt(ecToken).signature;
    const rsaSignature = decodeJwt(rsaToken).signature;
    vi.mocked(cryptoVerify).mockClear();
    for (const token of [
      withSignature(ecToken, ecSignature.subarray(1)),
      withSignature(ecToken, Buffer.concat([ecSignature, Buffer.alloc(1)])),
      forge(ec, 'der-signature'),
      withSignature(rsaToken, rsaSignature.subarray(1)),
      withSignature(rsaToken, Buffer.concat([rsaSignature, Buffer.alloc(1)])),
    ]) {
      await expectRefusal(verifyJws(token, h.opts), 'invalid signature');
    }
    expect(cryptoVerify).not.toHaveBeenCalled();
    // A right-length signature does reach it (and fails there).
    await expectRefusal(verifyJws(forge(ec, 'bad-signature'), h.opts), 'invalid signature');
    expect(cryptoVerify).toHaveBeenCalledTimes(1);
  });

  it('IV-5: an RSA signature shorter than the modulus is refused', async () => {
    const kit = new TestIssuer({ alg: 'RS256' });
    const token = mint(kit);
    const signature = decodeJwt(token).signature;
    await expectRefusal(verifyJws(withSignature(token, signature.subarray(1)), harness({ issuers: [kit] }).opts), 'invalid signature');
  });

  it('IV-5: a flipped signature bit is refused', async () => {
    const kit = new TestIssuer();
    await expectRefusal(verifyJws(forge(kit, 'bad-signature'), harness({ issuers: [kit] }).opts), 'invalid signature');
  });

  it('IV-5: a signature check that throws inside node:crypto is refused cleanly', async () => {
    // An RSA-PSS key restricted to SHA-512 makes crypto.verify throw for PS256 (SHA-256).
    const { publicKey } = generateKeyPairSync('rsa-pss', {
      modulusLength: 2048,
      hashAlgorithm: 'sha512',
      mgf1HashAlgorithm: 'sha512',
    });
    const token = compact({ alg: 'PS256', typ: 'at+jwt', kid: 'k-1' }, claims(), () => Buffer.alloc(256, 1));
    const h = harness({ configs: [issuerConfig(DEFAULT_ISSUER)], algorithms: ['PS256'] });
    h.addKey(DEFAULT_ISSUER, 'k-1', publicKey);
    await expectRefusal(verifyJws(token, h.opts), 'invalid signature');
  });

  it('IV-5: a private key from the key lookup is refused', async () => {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const token = compact({ alg: 'ES256', typ: 'at+jwt', kid: 'k-1' }, claims(), (input) => jwsSign('ES256', privateKey, input));
    const h = harness({ configs: [issuerConfig(DEFAULT_ISSUER)] });
    h.addKey(DEFAULT_ISSUER, 'k-1', privateKey);
    await expectRefusal(verifyJws(token, h.opts), 'signing key does not fit the algorithm');
  });

  it.each([
    ['undefined', undefined, 'unknown signing key'],
    ['null', null, 'unknown signing key'],
    ['a PEM string', '-----BEGIN PUBLIC KEY-----', 'signing key does not fit the algorithm'],
    ['a plain object', { asymmetricKeyType: 'ec', type: 'public' }, 'signing key does not fit the algorithm'],
  ])('IV-5: a key lookup that returns %s is refused cleanly', async (_label, value, message) => {
    const kit = new TestIssuer();
    const h = harness({ issuers: [kit] });
    h.keyFor.mockResolvedValue(value as unknown as KeyObject);
    await expectRefusal(verifyJws(mint(kit), h.opts), message);
  });

  describe('checkKeyForAlg', () => {
    type Pair = { privateKey: KeyObject; publicKey: KeyObject };
    const pairs: Record<string, Pair> = {};
    const accepts: Record<JwsAlgorithm, readonly string[]> = {
      ES256: ['p256'],
      ES384: ['p384'],
      RS256: ['rsa2048'],
      PS256: ['rsa2048', 'rsaPss2048'],
      EdDSA: ['ed25519'],
    };

    beforeAll(() => {
      pairs.p256 = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      pairs.p384 = generateKeyPairSync('ec', { namedCurve: 'P-384' });
      pairs.p521 = generateKeyPairSync('ec', { namedCurve: 'P-521' });
      pairs.secp256k1 = generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
      pairs.rsa1024 = generateKeyPairSync('rsa', { modulusLength: 1024 });
      pairs.rsa2048 = generateKeyPairSync('rsa', { modulusLength: 2048 });
      pairs.rsaPss1024 = generateKeyPairSync('rsa-pss', { modulusLength: 1024 });
      pairs.rsaPss2048 = generateKeyPairSync('rsa-pss', { modulusLength: 2048 });
      pairs.ed25519 = generateKeyPairSync('ed25519');
      pairs.ed448 = generateKeyPairSync('ed448');
      pairs.x25519 = generateKeyPairSync('x25519');
    });

    it('IV-5: binds key type, curve and size to each algorithm (public keys only)', () => {
      for (const alg of Object.keys(accepts) as JwsAlgorithm[]) {
        for (const [name, pair] of Object.entries(pairs)) {
          expect(checkKeyForAlg(pair.publicKey, alg), `${alg} with ${name}`).toBe(accepts[alg].includes(name));
          expect(checkKeyForAlg(pair.privateKey, alg), `${alg} with private ${name}`).toBe(false);
        }
      }
    });

    it('IV-5: refuses every key for an algorithm outside the supported set', () => {
      for (const alg of ['HS256', 'none', 'ES512', 'RS512', ''] as unknown as JwsAlgorithm[]) {
        for (const pair of Object.values(pairs)) expect(checkKeyForAlg(pair.publicKey, alg)).toBe(false);
      }
    });

    it('IV-5: RSA keys of 2048 to MAX_RSA_BITS (8192) bits are accepted; larger ones are refused', () => {
      expect(MAX_RSA_BITS).toBe(8192);
      for (const bits of [2048, 4096, 8192]) {
        const key = syntheticRsaKey(bits);
        expect(key.asymmetricKeyDetails?.modulusLength).toBe(bits);
        expect(checkKeyForAlg(key, 'RS256'), `RS256 with ${bits} bits`).toBe(true);
        expect(checkKeyForAlg(key, 'PS256'), `PS256 with ${bits} bits`).toBe(true);
      }
      for (const bits of [8193, 8200, 9216, 16_384]) {
        const key = syntheticRsaKey(bits);
        expect(key.asymmetricKeyDetails?.modulusLength).toBe(bits);
        expect(checkKeyForAlg(key, 'RS256'), `RS256 with ${bits} bits`).toBe(false);
        expect(checkKeyForAlg(key, 'PS256'), `PS256 with ${bits} bits`).toBe(false);
      }
    });

    it('IV-5: an RSA public exponent must be odd, at least 3 and below 2^32', () => {
      // Generated keys with e = 3 and the usual 65537.
      for (const publicExponent of [3, 65_537]) {
        const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicExponent });
        expect(publicKey.asymmetricKeyDetails?.publicExponent).toBe(BigInt(publicExponent));
        expect(checkKeyForAlg(publicKey, 'RS256'), `e = ${publicExponent}`).toBe(true);
        expect(checkKeyForAlg(publicKey, 'PS256'), `e = ${publicExponent}`).toBe(true);
      }
      // OpenSSL will not generate these, but Node imports them from a JWK, so
      // the refusal happens here, in checkKeyForAlg.
      for (const e of [3n, 65_537n, 2n ** 32n - 1n]) {
        expect(checkKeyForAlg(syntheticRsaKey(2048, e), 'RS256'), `e = ${e}`).toBe(true);
      }
      for (const e of [1n, 2n, 4n, 65_536n, 2n ** 32n, 2n ** 32n + 1n, 2n ** 64n + 1n]) {
        const key = syntheticRsaKey(2048, e);
        expect(key.asymmetricKeyDetails?.publicExponent).toBe(e);
        expect(checkKeyForAlg(key, 'RS256'), `RS256 with e = ${e}`).toBe(false);
        expect(checkKeyForAlg(key, 'PS256'), `PS256 with e = ${e}`).toBe(false);
      }
    });

    it('IV-5: an RSA key whose details lack the public exponent is refused', () => {
      const key = syntheticRsaKey(2048);
      Object.defineProperty(key, 'asymmetricKeyDetails', { value: { modulusLength: 2048 } });
      expect(checkKeyForAlg(key, 'RS256')).toBe(false);
      expect(checkKeyForAlg(key, 'PS256')).toBe(false);
    });

    it('IV-5: refuses values that are not KeyObjects', () => {
      for (const value of [undefined, null, 'pem', {}, { type: 'public', asymmetricKeyType: 'ec' }]) {
        expect(checkKeyForAlg(value as unknown as KeyObject, 'ES256')).toBe(false);
      }
    });
  });
});

// ─── IV-6: issuer ───

describe('IV-6: issuer', () => {
  it('IV-6: an unknown issuer is refused before any key lookup', async () => {
    const trusted = new TestIssuer();
    const stranger = new TestIssuer({ issuer: OTHER_ISSUER });
    const h = harness({ issuers: [trusted] });
    await expectRefusal(verifyJws(mint(stranger), h.opts), 'untrusted issuer');
    expect(h.keyFor).not.toHaveBeenCalled();
  });

  it('IV-6: an issuer that differs only by a trailing slash is refused (both ways)', async () => {
    const slashed = new TestIssuer({ issuer: `${DEFAULT_ISSUER}/` });
    const plainConfig = harness({ issuers: [slashed], configs: [issuerConfig(DEFAULT_ISSUER)] });
    await expectRefusal(verifyJws(mint(slashed), plainConfig.opts), 'untrusted issuer');

    const plain = new TestIssuer();
    const slashedConfig = harness({ issuers: [plain], configs: [issuerConfig(`${DEFAULT_ISSUER}/`)] });
    await expectRefusal(verifyJws(mint(plain), slashedConfig.opts), 'untrusted issuer');
  });

  it('IV-6: issuer comparison is case-sensitive', async () => {
    const upper = new TestIssuer({ issuer: 'https://ISSUER.test.invalid' });
    const h = harness({ issuers: [upper], configs: [issuerConfig(DEFAULT_ISSUER)] });
    await expectRefusal(verifyJws(mint(upper), h.opts), 'untrusted issuer');
  });

  it.each([['missing', undefined], ['an array', [DEFAULT_ISSUER]], ['a number', 42], ['null', null]])(
    'IV-6: an iss that is %s is refused',
    async (_label, iss) => {
      const kit = new TestIssuer();
      const token = iss === undefined ? mint(kit, {}, { omit: ['iss'] }) : mint(kit, { iss });
      await expectRefusal(verifyJws(token, harness({ issuers: [kit] }).opts), 'untrusted issuer');
    },
  );

  it('IV-6: a configuration entry whose issuer differs from its map key is refused', async () => {
    const kit = new TestIssuer();
    const h = harness({ issuers: [kit] });
    const trusted = new Map([[DEFAULT_ISSUER, issuerConfig(OTHER_ISSUER)]]);
    await expectRefusal(verifyJws(mint(kit), { ...h.opts, trusted }), 'untrusted issuer');
  });

  it("IV-6: a token naming issuer A but signed with issuer B's key is refused", async () => {
    const a = new TestIssuer();
    const b = new TestIssuer({ issuer: OTHER_ISSUER });
    const token = mint(b, { iss: a.issuer });
    const h = harness({ issuers: [a, b] });
    await expectRefusal(verifyJws(token, h.opts), 'unknown signing key');
    expect(h.keyFor.mock.calls).toEqual([[a.issuer, b.activeKid, 'ES256']]);
  });
});

// ─── IV-7: exp ───

describe('IV-7: expiry', () => {
  it('IV-7: exp past by more than the clock skew is refused', async () => {
    const kit = new TestIssuer();
    await expectRefusal(verifyJws(mint(kit, {}, { exp: NOW_S - SKEW_S - 1 }), harness({ issuers: [kit] }).opts), 'token expired');
  });

  it('IV-7: exp exactly the clock skew in the past is refused', async () => {
    const kit = new TestIssuer();
    await expectRefusal(verifyJws(mint(kit, {}, { exp: NOW_S - SKEW_S }), harness({ issuers: [kit] }).opts), 'token expired');
  });

  it('IV-7: exp past within the clock skew is accepted', async () => {
    const kit = new TestIssuer();
    const info = await verifyJws(mint(kit, {}, { exp: NOW_S - SKEW_S + 1 }), harness({ issuers: [kit] }).opts);
    expect(info.expiresAt).toBe(NOW_S - SKEW_S + 1);
  });

  it('IV-7: with zero skew, exp must be after now', async () => {
    const kit = new TestIssuer();
    const h = harness({ issuers: [kit], clockSkewSeconds: 0 });
    await expectRefusal(verifyJws(mint(kit, {}, { exp: NOW_S }), h.opts), 'token expired');
    await expect(verifyJws(mint(kit, {}, { exp: NOW_S + 1 }), h.opts)).resolves.toMatchObject({ expiresAt: NOW_S + 1 });
  });

  it('IV-7: a missing exp is refused', async () => {
    const kit = new TestIssuer();
    await expectRefusal(verifyJws(mint(kit, {}, { omit: ['exp'] }), harness({ issuers: [kit] }).opts), 'invalid claims');
  });

  it.each([['a numeric string', String(NOW_S + 300)], ['null', null], ['true', true], ['an object', { v: NOW_S + 300 }], ['an array', [NOW_S + 300]]])(
    'IV-7: an exp that is %s is refused',
    async (_label, exp) => {
      const kit = new TestIssuer();
      await expectRefusal(verifyJws(mint(kit, {}, { exp }), harness({ issuers: [kit] }).opts), 'invalid claims');
    },
  );

  it('IV-7: an exp that parses to Infinity (1e999) is refused', async () => {
    const kit = new TestIssuer();
    const payload = JSON.stringify(claims({ exp: 0 })).replace('"exp":0', '"exp":1e999');
    const token = kit.signSegments(kitHeader(kit), b64u(payload));
    await expectRefusal(verifyJws(token, harness({ issuers: [kit] }).opts), 'invalid claims');
  });

  it('IV-7: time comes from the injected clock, not the wall clock', async () => {
    const kit = new TestIssuer();
    const past = 1_000_000_000;
    const token = kit.mint({ sub: SUB }, { nowSeconds: past });
    await expect(verifyJws(token, harness({ issuers: [kit], nowSeconds: past }).opts)).resolves.toMatchObject({
      expiresAt: past + 300,
    });
    await expectRefusal(verifyJws(token, harness({ issuers: [kit] }).opts), 'token expired');
  });
});

// ─── IV-8: nbf and iat ───

describe('IV-8: nbf and iat', () => {
  it('IV-8: nbf beyond the clock skew in the future is refused', async () => {
    const kit = new TestIssuer();
    await expectRefusal(verifyJws(mint(kit, {}, { nbf: NOW_S + SKEW_S + 1 }), harness({ issuers: [kit] }).opts), 'token not yet valid');
  });

  it('IV-8: nbf within the clock skew in the future is accepted', async () => {
    const kit = new TestIssuer();
    await expect(verifyJws(mint(kit, {}, { nbf: NOW_S + SKEW_S }), harness({ issuers: [kit] }).opts)).resolves.toBeDefined();
  });

  it('IV-8: a string nbf is refused, never skipped (FU-19)', async () => {
    const kit = new TestIssuer();
    const h = harness({ issuers: [kit] });
    await expectRefusal(verifyJws(mint(kit, {}, { nbf: String(NOW_S + 3600) }), h.opts), 'invalid claims');
    await expectRefusal(verifyJws(mint(kit, {}, { nbf: String(NOW_S - 10) }), h.opts), 'invalid claims');
    await expectRefusal(verifyJws(mint(kit, {}, { nbf: 'not a date' }), h.opts), 'invalid claims');
  });

  it.each([['null', null], ['true', true], ['an array', [NOW_S]]])('IV-8: an nbf that is %s is refused', async (_label, nbf) => {
    const kit = new TestIssuer();
    await expectRefusal(verifyJws(mint(kit, {}, { nbf }), harness({ issuers: [kit] }).opts), 'invalid claims');
  });

  it('IV-8: a token without nbf or iat is accepted', async () => {
    const kit = new TestIssuer();
    await expect(verifyJws(mint(kit, {}, { omit: ['nbf', 'iat'] }), harness({ issuers: [kit] }).opts)).resolves.toBeDefined();
  });

  it.each([['a numeric string', String(NOW_S)], ['null', null], ['an object', {}]])('IV-8: an iat that is %s is refused', async (_label, iat) => {
    const kit = new TestIssuer();
    await expectRefusal(verifyJws(mint(kit, { iat }), harness({ issuers: [kit] }).opts), 'invalid claims');
  });

  it('IV-8: iat beyond the clock skew in the future is refused', async () => {
    const kit = new TestIssuer();
    const h = harness({ issuers: [kit] });
    await expectRefusal(verifyJws(mint(kit, { iat: NOW_S + SKEW_S + 1 }), h.opts), 'token not yet valid');
    await expect(verifyJws(mint(kit, { iat: NOW_S + SKEW_S }), h.opts)).resolves.toBeDefined();
  });
});

// ─── IV-9: audience ───

describe('IV-9: audience', () => {
  it("IV-9: an audience for another endpoint is refused", async () => {
    const kit = new TestIssuer();
    await expectRefusal(verifyJws(mint(kit, {}, { aud: AUDIENCE_APPROVER }), harness({ issuers: [kit] }).opts), 'invalid audience');
  });

  it('IV-9: a token naming two audiences is refused even when one matches (RT-19)', async () => {
    const kit = new TestIssuer();
    const both = harness({ issuers: [kit], configs: [issuerConfig(kit.issuer, { audiences: [AUDIENCE_MCP, AUDIENCE_APPROVER] })] });
    await expectRefusal(verifyJws(mint(kit, {}, { aud: [AUDIENCE_MCP, AUDIENCE_APPROVER] }), both.opts), 'invalid audience');
    await expectRefusal(verifyJws(mint(kit, {}, { aud: [AUDIENCE_APPROVER, AUDIENCE_MCP] }), both.opts), 'invalid audience');
    await expectRefusal(verifyJws(mint(kit, {}, { aud: [AUDIENCE_MCP, AUDIENCE_MCP] }), both.opts), 'invalid audience');
    const one = harness({ issuers: [kit] });
    await expectRefusal(verifyJws(mint(kit, {}, { aud: [AUDIENCE_MCP, AUDIENCE_APPROVER] }), one.opts), 'invalid audience');
  });

  it('IV-9: a one-element audience array is accepted', async () => {
    const kit = new TestIssuer();
    const info = await verifyJws(mint(kit, {}, { aud: [AUDIENCE_MCP] }), harness({ issuers: [kit] }).opts);
    expect(info.resource?.href).toBe(AUDIENCE_MCP);
    expect(info.extra?.aud).toEqual([AUDIENCE_MCP]);
  });

  it('IV-9: a non-URL audience is refused as invalid_token, never a TypeError (FU-19)', async () => {
    const kit = new TestIssuer();
    // Listed in the configuration, so only the URL check can refuse it.
    const h = harness({ issuers: [kit], configs: [issuerConfig(kit.issuer, { audiences: ['not a url', AUDIENCE_MCP] })] });
    await expectRefusal(verifyJws(mint(kit, {}, { aud: 'not a url' }), h.opts), 'invalid audience');
    await expectRefusal(verifyJws(mint(kit, {}, { aud: ['not a url'] }), h.opts), 'invalid audience');
  });

  it('IV-9: a missing audience is refused', async () => {
    const kit = new TestIssuer();
    await expectRefusal(verifyJws(mint(kit, {}, { omit: ['aud'] }), harness({ issuers: [kit] }).opts), 'invalid audience');
  });

  it.each([['an empty array', []], ['an empty string', ''], ['a number', 42], ['an object', { href: AUDIENCE_MCP }], ['[42]', [42]], ['null', null], ['[null]', [null]]])(
    'IV-9: an audience that is %s is refused',
    async (_label, aud) => {
      const kit = new TestIssuer();
      await expectRefusal(verifyJws(mint(kit, {}, { aud }), harness({ issuers: [kit] }).opts), 'invalid audience');
    },
  );

  it("IV-9: a URL audience the issuer's configuration does not list is refused", async () => {
    const kit = new TestIssuer();
    const h = harness({ issuers: [kit] });
    for (const aud of ['https://elsewhere.test.invalid/mcp', `${AUDIENCE_MCP}/`, AUDIENCE_MCP.toUpperCase(), `${AUDIENCE_MCP}#x`, ` ${AUDIENCE_MCP}`]) {
      await expectRefusal(verifyJws(mint(kit, {}, { aud }), h.opts), 'invalid audience');
    }
  });

  it('IV-9: each issuer accepts only its own configured audiences', async () => {
    const a = new TestIssuer();
    const b = new TestIssuer({ issuer: OTHER_ISSUER });
    const h = harness({
      issuers: [a, b],
      configs: [issuerConfig(a.issuer, { audiences: [AUDIENCE_MCP] }), issuerConfig(b.issuer, { audiences: [AUDIENCE_APPROVER] })],
    });
    await expect(verifyJws(mint(b, {}, { aud: AUDIENCE_APPROVER }), h.opts)).resolves.toBeDefined();
    await expectRefusal(verifyJws(mint(b, {}, { aud: AUDIENCE_MCP }), h.opts), 'invalid audience');
    await expectRefusal(verifyJws(mint(a, {}, { aud: AUDIENCE_APPROVER }), h.opts), 'invalid audience');
  });
});

// ─── IV-12: token format and header handling ───

describe('IV-12: token format and header handling', () => {
  it('IV-12: a token without exactly three segments is refused', async () => {
    const kit = new TestIssuer();
    const h = harness({ issuers: [kit] });
    const valid = mint(kit);
    for (const token of [forge(kit, 'two-segments'), `${valid}.${valid.split('.')[2]}`, 'abc', '', '..', `${valid}.`]) {
      await expectRefusal(verifyJws(token, h.opts), 'malformed token');
    }
    expect(h.keyFor).not.toHaveBeenCalled();
  });

  it('IV-12: a $ in any segment is refused', async () => {
    const kit = new TestIssuer();
    const h = harness({ issuers: [kit] });
    await expectRefusal(verifyJws(forge(kit, 'invalid-base64url'), h.opts), 'malformed token');
    const [header, payload, signature] = mint(kit).split('.') as [string, string, string];
    await expectRefusal(verifyJws(kit.signSegments(`$${header}`, payload), h.opts), 'malformed token');
    await expectRefusal(verifyJws(`${header}.${payload}.${signature.slice(0, 10)}$${signature.slice(10)}`, h.opts), 'malformed token');
  });

  it('IV-12: padding and standard-base64 characters are refused', async () => {
    const kit = new TestIssuer();
    const h = harness({ issuers: [kit] });
    const [header, payload, signature] = mint(kit).split('.') as [string, string, string];
    const standard = Buffer.from(signature, 'base64url').toString('base64');
    for (const token of [
      `${header}.${payload}.${signature}=`,
      `${header}.${payload}.${signature}==`,
      kit.signSegments(`${header}=`, payload),
      `${header}.${payload}.${standard}`,
      `${header}.${payload}.${signature.slice(0, 4)}+/${signature.slice(6)}`,
      `${header}. ${payload}.${signature}`,
      `${header}.${payload}.${signature}\n`,
    ]) {
      await expectRefusal(verifyJws(token, h.opts), 'malformed token');
    }
  });

  it('IV-12: base64url that is not in canonical form is refused', async () => {
    const kit = new TestIssuer();
    const h = harness({ issuers: [kit] });
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

    // Stray low bits in the last signature character: the same signature bytes,
    // so only the canonical-form check stands between this and acceptance.
    const token = mint(kit);
    const [header, payload, signature] = token.split('.') as [string, string, string];
    expect(signature.length % 4).toBe(2); // 64 bytes: the last character has 4 unused bits
    const last = alphabet.indexOf(signature.at(-1)!);
    const stray = `${signature.slice(0, -1)}${alphabet[(last & ~0b1111) | 0b0001]}`;
    expect(Buffer.from(stray, 'base64url')).toEqual(Buffer.from(signature, 'base64url'));
    await expectRefusal(verifyJws(`${header}.${payload}.${stray}`, h.opts), 'malformed token');

    // A trailing character Node's decoder drops (length % 4 === 1), signed as is.
    let payloadSegment = seg(claims());
    for (let pad = ''; payloadSegment.length % 4 !== 0; pad += 'x') payloadSegment = seg(claims({ x_pad: pad }));
    expect(Buffer.from(`${payloadSegment}A`, 'base64url')).toEqual(Buffer.from(payloadSegment, 'base64url'));
    await expectRefusal(verifyJws(kit.signSegments(kitHeader(kit), `${payloadSegment}A`), h.opts), 'malformed token');
  });

  it('IV-12: a header or payload that is not JSON is refused', async () => {
    const kit = new TestIssuer();
    const h = harness({ issuers: [kit] });
    await expectRefusal(verifyJws(kit.signSegments(b64u('not json'), seg(claims())), h.opts), 'malformed token');
    await expectRefusal(verifyJws(kit.signSegments(kitHeader(kit), b64u('{"iss":')), h.opts), 'malformed token');
  });

  it.each([['an array', [claims()]], ['a string', 'claims'], ['a number', 42], ['null', null], ['true', true]])(
    'IV-12: a payload that is %s is refused',
    async (_label, payload) => {
      const kit = new TestIssuer();
      await expectRefusal(verifyJws(kit.signSegments(kitHeader(kit), seg(payload)), harness({ issuers: [kit] }).opts), 'malformed token');
    },
  );

  it('IV-12: a header that is not a JSON object is refused', async () => {
    const kit = new TestIssuer();
    const h = harness({ issuers: [kit] });
    for (const header of [[{ alg: 'ES256', kid: kit.activeKid }], null, 'ES256']) {
      await expectRefusal(verifyJws(kit.signSegments(seg(header), seg(claims())), h.opts), 'malformed token');
    }
  });

  it('IV-12: a payload that is not valid UTF-8, or starts with a byte-order mark, is refused', async () => {
    const kit = new TestIssuer();
    const h = harness({ issuers: [kit] });
    const json = JSON.stringify(claims());
    const invalidUtf8 = Buffer.concat([Buffer.from(json.slice(0, -1)), Buffer.from(',"x":"'), Buffer.from([0xff]), Buffer.from('"}')]);
    await expectRefusal(verifyJws(kit.signSegments(kitHeader(kit), b64u(invalidUtf8)), h.opts), 'malformed token');
    const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(json)]);
    await expectRefusal(verifyJws(kit.signSegments(kitHeader(kit), b64u(withBom)), h.opts), 'malformed token');
  });

  it('IV-12: a crit header is refused', async () => {
    const kit = new TestIssuer();
    const h = harness({ issuers: [kit] });
    await expectRefusal(verifyJws(forge(kit, 'crit-header'), h.opts), 'malformed token');
    await expectRefusal(verifyJws(mint(kit, {}, { header: { crit: [] } }), h.opts), 'malformed token');
    await expectRefusal(verifyJws(mint(kit, {}, { header: { crit: ['b64'], b64: false } }), h.opts), 'malformed token');
    expect(h.keyFor).not.toHaveBeenCalled();
  });

  it("IV-12: a typ outside the issuer's list is refused", async () => {
    const kit = new TestIssuer();
    const atJwtOnly = harness({ issuers: [kit], configs: [issuerConfig(kit.issuer, { typ: ['at+jwt'] })] });
    for (const typ of [
      'JWT',
      'at+jwt ',
      ' at+jwt',
      'text/at+jwt',
      'application/jwt',
      'application/at+jwt ',
      'at+jwt; x=y',
      undefined,
      null,
      42,
      ['at+jwt'],
    ]) {
      await expectRefusal(verifyJws(mint(kit, {}, { header: { typ } }), atJwtOnly.opts), 'unsupported token type');
    }
    expect(atJwtOnly.keyFor).not.toHaveBeenCalled();
    await expect(verifyJws(mint(kit), atJwtOnly.opts)).resolves.toBeDefined();
  });

  it('IV-12: typ JWT is accepted when the issuer lists it', async () => {
    const kit = new TestIssuer();
    await expect(verifyJws(mint(kit, {}, { header: { typ: 'JWT' } }), harness({ issuers: [kit] }).opts)).resolves.toBeDefined();
  });

  it('IV-12: typ is compared as an RFC 7515 media type (implied application/, ASCII case ignored)', async () => {
    const kit = new TestIssuer();
    const accepts = async (configured: readonly string[], typ: string): Promise<void> => {
      const h = harness({ issuers: [kit], configs: [issuerConfig(kit.issuer, { typ: configured })] });
      await expect(verifyJws(mint(kit, {}, { header: { typ } }), h.opts), `${typ} under ${configured.join(',')}`).resolves.toBeDefined();
    };
    for (const typ of ['at+jwt', 'application/at+jwt', 'AT+JWT', 'Application/AT+JWT']) await accepts(['at+jwt'], typ);
    for (const typ of ['jwt', 'JWT', 'application/jwt', 'APPLICATION/JWT']) await accepts(['JWT'], typ);
    // The configured entries are normalised the same way.
    for (const typ of ['at+jwt', 'application/at+jwt']) await accepts(['application/AT+JWT'], typ);
  });

  it('IV-12: typ parameters are kept and must match verbatim', async () => {
    const kit = new TestIssuer();
    const h = harness({ issuers: [kit], configs: [issuerConfig(kit.issuer, { typ: ['at+jwt; x=y'] })] });
    await expect(verifyJws(mint(kit, {}, { header: { typ: 'at+jwt; x=y' } }), h.opts)).resolves.toBeDefined();
    for (const typ of ['at+jwt', 'at+jwt;x=y', 'at+jwt; x=z']) {
      await expectRefusal(verifyJws(mint(kit, {}, { header: { typ } }), h.opts), 'unsupported token type');
    }
  });

  it('IV-12: typ case folding is ASCII only', async () => {
    const kit = new TestIssuer();
    const h = harness({ issuers: [kit], configs: [issuerConfig(kit.issuer, { typ: ['token+jwt'] })] });
    await expect(verifyJws(mint(kit, {}, { header: { typ: 'TOKEN+JWT' } }), h.opts)).resolves.toBeDefined();
    // U+212A KELVIN SIGN lowercases to an ASCII "k" under String#toLowerCase.
    expect('TOKEN+JWT'.toLowerCase()).toBe('token+jwt');
    await expectRefusal(verifyJws(mint(kit, {}, { header: { typ: 'TOKEN+JWT' } }), h.opts), 'unsupported token type');
  });

  it('IV-12: a non-string entry in the typ list never matches and never throws', async () => {
    const kit = new TestIssuer();
    const mixed = issuerConfig(kit.issuer, { typ: [42, 'at+jwt'] as unknown as string[] });
    await expect(verifyJws(mint(kit), harness({ issuers: [kit], configs: [mixed] }).opts)).resolves.toBeDefined();
    const none = issuerConfig(kit.issuer, { typ: [null] as unknown as string[] });
    await expectRefusal(verifyJws(mint(kit), harness({ issuers: [kit], configs: [none] }).opts), 'unsupported token type');
  });

  it('IV-12: a token over maxTokenBytes is refused before any key lookup', async () => {
    const kit = new TestIssuer();
    const h = harness({ issuers: [kit] });
    const oversize = forge(kit, 'oversize');
    expect(oversize.length).toBeGreaterThan(MAX_TOKEN_BYTES);
    await expectRefusal(verifyJws(oversize, h.opts), 'malformed token');
    expect(h.keyFor).not.toHaveBeenCalled();

    const token = mint(kit);
    await expect(verifyJws(token, harness({ issuers: [kit], maxTokenBytes: token.length }).opts)).resolves.toBeDefined();
    await expectRefusal(verifyJws(token, harness({ issuers: [kit], maxTokenBytes: token.length - 1 }).opts), 'malformed token');
  });

  it.each([['missing', undefined], ['empty', ''], ['a number', 7], ['an array', ['k']]])('IV-12: a kid that is %s is refused', async (_label, kid) => {
    const kit = new TestIssuer();
    const token = kit.signSegments(kitHeader(kit, { kid }), seg(claims()));
    const h = harness({ issuers: [kit] });
    await expectRefusal(verifyJws(token, h.opts), 'malformed token');
    expect(h.keyFor).not.toHaveBeenCalled();
  });

  it('IV-12: jku and x5u headers are ignored and never fetched', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('fetch must not be called'));
    const kit = new TestIssuer();
    const h = harness({ issuers: [kit] });
    await expect(verifyJws(forge(kit, 'jku-header'), h.opts)).resolves.toBeDefined();
    const x5u = mint(kit, {}, { header: { x5u: 'https://keys.attacker.test.invalid/cert.pem' } });
    await expect(verifyJws(x5u, h.opts)).resolves.toBeDefined();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(h.keyFor.mock.calls).toEqual([
      [kit.issuer, kit.activeKid, 'ES256'],
      [kit.issuer, kit.activeKid, 'ES256'],
    ]);
  });

  it('IV-12: a key embedded in the token (jwk, x5c) is never used', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('fetch must not be called'));
    const kit = new TestIssuer();
    const attacker = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const attackerJwk = attacker.publicKey.export({ format: 'jwk' });
    const der = attacker.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const token = compact(
      { alg: 'ES256', typ: 'at+jwt', kid: kit.activeKid, jwk: attackerJwk, x5c: [der] },
      claims(),
      (input) => jwsSign('ES256', attacker.privateKey, input),
    );
    await expectRefusal(verifyJws(token, harness({ issuers: [kit] }).opts), 'invalid signature');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([['undefined', undefined], ['null', null], ['a number', 42], ['an object', {}]])('IV-12: a token that is %s is refused', async (_label, token) => {
    const kit = new TestIssuer();
    await expectRefusal(verifyJws(token as unknown as string, harness({ issuers: [kit] }).opts), 'malformed token');
  });
});

// ─── Fail-closed options and lookups ───

describe('fail-closed options', () => {
  it.each([
    ['clockSkewSeconds NaN', { clockSkewSeconds: Number.NaN }],
    ['clockSkewSeconds -1', { clockSkewSeconds: -1 }],
    ['clockSkewSeconds Infinity', { clockSkewSeconds: Number.POSITIVE_INFINITY }],
    ['clockSkewSeconds as a string', { clockSkewSeconds: '60' }],
    ['maxTokenBytes 0', { maxTokenBytes: 0 }],
    ['maxTokenBytes NaN', { maxTokenBytes: Number.NaN }],
    ['maxTokenBytes Infinity', { maxTokenBytes: Number.POSITIVE_INFINITY }],
    ['maxTokenBytes 1.5', { maxTokenBytes: 1.5 }],
    ['now() returning NaN', { now: () => Number.NaN }],
    ['now() returning a string', { now: () => '1900000000000' }],
    ['algorithms as a string', { algorithms: 'ES256' }],
  ])('options: %s refuses every token', async (_label, override) => {
    const kit = new TestIssuer();
    const h = harness({ issuers: [kit] });
    await expectRefusal(verifyJws(mint(kit), { ...h.opts, ...(override as Partial<JwsVerifyOptions>) }), 'token verification failed');
    expect(h.keyFor).not.toHaveBeenCalled();
  });

  it.each([
    ['audiences', { audiences: AUDIENCE_MCP }],
    ['typ', { typ: 'at+jwt' }],
    ['clientIdClaims', { clientIdClaims: 'client_id' }],
    ['scopeClaims', { scopeClaims: 'scope' }],
    ['tenantClaim', { tenantClaim: 42 }],
  ])('options: an issuer configuration with an invalid %s refuses its tokens', async (_label, override) => {
    const kit = new TestIssuer();
    const config = { ...issuerConfig(kit.issuer), ...override } as unknown as IssuerVerifyConfig;
    await expectRefusal(verifyJws(mint(kit), harness({ issuers: [kit], configs: [config] }).opts), 'token verification failed');
  });

  it('options: a key lookup that throws refuses the token without passing its error on', async () => {
    const kit = new TestIssuer();
    const h = harness({ issuers: [kit] });
    h.keyFor.mockRejectedValue(new TypeError(`lookup failed for ${SUB}`));
    await expectRefusal(verifyJws(mint(kit), h.opts), 'unknown signing key');
  });

  it('options: an unexpected internal error becomes a clean refusal', async () => {
    const kit = new TestIssuer();
    const h = harness({ issuers: [kit] });
    const broken = { ...h.opts, trusted: {} as unknown as JwsVerifyOptions['trusted'] };
    await expectRefusal(verifyJws(mint(kit), broken), 'token verification failed');
    await expectRefusal(verifyJws(mint(kit), undefined as unknown as JwsVerifyOptions), 'token verification failed');
  });

  it('options: a configured clientId or scope claim with the wrong type refuses the token', async () => {
    const kit = new TestIssuer();
    const h = harness({ issuers: [kit] });
    await expectRefusal(verifyJws(mint(kit, { client_id: 42, azp: 'app-b' }), h.opts), 'invalid claims');
    await expectRefusal(verifyJws(mint(kit, { client_id: null }), h.opts), 'invalid claims');
    await expectRefusal(verifyJws(mint(kit, { scope: 42, scp: 'admin' }), h.opts), 'invalid claims');
    await expectRefusal(verifyJws(mint(kit, { scope: ['mcp', 7] }), h.opts), 'invalid claims');
    await expectRefusal(verifyJws(mint(kit, { scope: null }), h.opts), 'invalid claims');
  });
});
