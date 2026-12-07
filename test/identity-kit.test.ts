import { describe, it, expect, afterEach } from 'vitest';
import { createHmac, createPublicKey, verify } from 'node:crypto';
import { createServer, get as httpGet } from 'node:http';
import * as kit from './support/identity-kit.js';
import {
  AUDIENCE_APPROVER,
  AUDIENCE_MCP,
  DEFAULT_ISSUER,
  TestIssuer,
  actChain,
  decodeJwt,
  startIssuerServer,
  toVerifiedToken,
} from './support/identity-kit.js';
import type { ForgeKind, IssuerServer, KitJwk, KitKeyAlg, MintOptions } from './support/identity-kit.js';
import { deepContains, expectNoCanary, newCanary } from './support/canary.js';

// ─── Test Helpers ───

const NOW = 1_700_000_000;
const SEGMENT = /^[A-Za-z0-9_-]+$/;
const PRIVATE_JWK_MEMBERS = ['d', 'p', 'q', 'dp', 'dq', 'qi'] as const;
const ALL_ALGS: readonly KitKeyAlg[] = ['ES256', 'RS256', 'ES256-on-P384', 'RS256-weak'];

function jwkFor(issuer: TestIssuer, kid: string): KitJwk {
  const jwk = issuer.jwks().keys.find((k) => k.kid === kid);
  if (!jwk) throw new Error(`no published JWK ${kid}`);
  return jwk;
}

/** Verify a compact JWS the way a correct verifier would for the key's type. */
function verifiesWith(token: string, jwk: KitJwk): boolean {
  const { signingInput, signature } = decodeJwt(token);
  const key = createPublicKey({ key: jwk, format: 'jwk' });
  if (key.asymmetricKeyType === 'ec') {
    return verify('sha256', Buffer.from(signingInput), { key, dsaEncoding: 'ieee-p1363' }, signature);
  }
  return verify('sha256', Buffer.from(signingInput), key, signature);
}

function segments(token: string): string[] {
  return token.split('.');
}

function decodeSegment(segment: string): unknown {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
}

// ─── TestIssuer: minting ───

describe('identity kit: TestIssuer minting', () => {
  it('kit: mint() returns three base64url segments with the documented header and default claims', () => {
    const issuer = new TestIssuer();
    const token = issuer.mint({}, { nowSeconds: NOW });

    const parts = segments(token);
    expect(parts).toHaveLength(3);
    for (const part of parts) expect(part).toMatch(SEGMENT);

    const { header, payload } = decodeJwt(token);
    expect(header).toEqual({ alg: 'ES256', typ: 'at+jwt', kid: issuer.activeKid });
    expect(payload).toEqual({
      iss: DEFAULT_ISSUER,
      sub: 'user-1',
      client_id: 'app-a',
      scope: 'mcp',
      oid: 'person-1',
      tid: 'tenant-1',
      aud: AUDIENCE_MCP,
      iat: NOW,
      nbf: NOW,
      exp: NOW + 300,
      jti: expect.any(String),
    });
    expect(decodeJwt(issuer.mint()).payload.jti).not.toBe(payload.jti);
    expect(issuer.issuer).toBe(DEFAULT_ISSUER);
  });

  it('kit: the default issuer and both audiences use the reserved .invalid TLD', () => {
    for (const url of [DEFAULT_ISSUER, AUDIENCE_MCP, AUDIENCE_APPROVER]) {
      expect(new URL(url).hostname.endsWith('.invalid')).toBe(true);
    }
    expect(AUDIENCE_MCP).toBe('https://gate.test.invalid/mcp');
    expect(AUDIENCE_APPROVER).toBe('https://gate.test.invalid/approver');
  });

  const ALG_CASES: ReadonlyArray<{
    alg: KitKeyAlg;
    headerAlg: string;
    sigBytes: number;
    check: (jwk: KitJwk) => void;
  }> = [
    { alg: 'ES256', headerAlg: 'ES256', sigBytes: 64, check: (jwk) => expect(jwk.crv).toBe('P-256') },
    { alg: 'ES256-on-P384', headerAlg: 'ES256', sigBytes: 96, check: (jwk) => expect(jwk.crv).toBe('P-384') },
    {
      alg: 'RS256',
      headerAlg: 'RS256',
      sigBytes: 256,
      check: (jwk) => expect(createPublicKey({ key: jwk, format: 'jwk' }).asymmetricKeyDetails?.modulusLength).toBe(2048),
    },
    {
      alg: 'RS256-weak',
      headerAlg: 'RS256',
      sigBytes: 128,
      check: (jwk) => expect(createPublicKey({ key: jwk, format: 'jwk' }).asymmetricKeyDetails?.modulusLength).toBe(1024),
    },
  ];

  it.each(ALG_CASES)(
    'kit: a $alg token verifies with crypto.verify against its published JWK (advertised as $headerAlg)',
    ({ alg, headerAlg, sigBytes, check }) => {
      const issuer = new TestIssuer({ alg });
      const token = issuer.mint();
      const jwk = jwkFor(issuer, issuer.activeKid);

      expect(issuer.alg).toBe(alg);
      expect(decodeJwt(token).header.alg).toBe(headerAlg);
      expect(jwk).toMatchObject({ kid: issuer.activeKid, alg: headerAlg, use: 'sig' });
      check(jwk);
      expect(decodeJwt(token).signature).toHaveLength(sigBytes);
      expect(verifiesWith(token, jwk)).toBe(true);
    },
  );

  it('kit: jwks() never publishes a private key member', () => {
    for (const alg of ALL_ALGS) {
      const issuer = new TestIssuer({ alg });
      issuer.rotate();
      const { keys } = issuer.jwks();
      expect(keys).toHaveLength(2);
      for (const jwk of keys) {
        for (const member of PRIVATE_JWK_MEMBERS) expect(jwk).not.toHaveProperty(member);
      }
    }
  });

  it('kit: jwks() returns copies, so mutating them changes nothing', () => {
    const issuer = new TestIssuer();
    const first = issuer.jwks();
    first.keys[0]!.kid = 'tampered';
    first.keys.length = 0;
    expect(issuer.jwks().keys).toHaveLength(1);
    expect(issuer.jwks().keys[0]!.kid).toBe(issuer.activeKid);
  });

  it('kit: rotate() changes activeKid and keeps the old key published; retire() removes it', () => {
    const issuer = new TestIssuer();
    const oldKid = issuer.activeKid;
    const newKid = issuer.rotate();

    expect(newKid).not.toBe(oldKid);
    expect(issuer.activeKid).toBe(newKid);
    expect(issuer.jwks().keys.map((k) => k.kid)).toEqual([oldKid, newKid]);

    const fresh = issuer.mint();
    expect(decodeJwt(fresh).header.kid).toBe(newKid);
    expect(verifiesWith(fresh, jwkFor(issuer, newKid))).toBe(true);

    const old = issuer.mint({}, { kid: oldKid });
    expect(decodeJwt(old).header.kid).toBe(oldKid);
    expect(verifiesWith(old, jwkFor(issuer, oldKid))).toBe(true);

    issuer.retire(oldKid);
    expect(issuer.jwks().keys.map((k) => k.kid)).toEqual([newKid]);
    expect(() => issuer.mint({}, { kid: oldKid })).toThrow(/no signing key/);
    issuer.retire('never-existed');
    expect(issuer.jwks().keys).toHaveLength(1);
  });

  it('kit: rotate({ alg }) adds a key of another type to the same issuer', () => {
    const issuer = new TestIssuer();
    const rsaKid = issuer.rotate({ alg: 'RS256' });
    const token = issuer.mint();
    expect(decodeJwt(token).header).toMatchObject({ alg: 'RS256', kid: rsaKid });
    expect(jwkFor(issuer, rsaKid).kty).toBe('RSA');
    expect(verifiesWith(token, jwkFor(issuer, rsaKid))).toBe(true);
    expect(issuer.alg).toBe('ES256');
  });

  it('kit: an unknown key algorithm is refused', () => {
    expect(() => new TestIssuer({ alg: 'HS256' as KitKeyAlg })).toThrow(/key algorithm/);
    expect(() => new TestIssuer().rotate({ alg: 'toString' as KitKeyAlg })).toThrow(/key algorithm/);
  });

  it('kit: claims override the defaults; aud, nbf and exp options take any value', () => {
    const issuer = new TestIssuer();
    const claimsOf = (claims: Record<string, unknown>, opts: MintOptions = {}) =>
      decodeJwt(issuer.mint(claims, { nowSeconds: NOW, ...opts })).payload;

    expect(claimsOf({ sub: 42 }).sub).toBe(42);
    expect(claimsOf({ sub: { nested: true } }).sub).toEqual({ nested: true });
    expect(claimsOf({ tid: '' }).tid).toBe('');
    expect(claimsOf({ aud: AUDIENCE_APPROVER }).aud).toBe(AUDIENCE_APPROVER);

    expect(claimsOf({}, { aud: AUDIENCE_APPROVER }).aud).toBe(AUDIENCE_APPROVER);
    expect(claimsOf({}, { aud: [AUDIENCE_MCP] }).aud).toEqual([AUDIENCE_MCP]);
    expect(claimsOf({}, { aud: [AUDIENCE_MCP, AUDIENCE_APPROVER] }).aud).toEqual([AUDIENCE_MCP, AUDIENCE_APPROVER]);
    expect(claimsOf({}, { aud: 'not a url' }).aud).toBe('not a url');
    expect(claimsOf({}, { aud: 42 }).aud).toBe(42);
    expect(claimsOf({ aud: 'claim' }, { aud: 'option' }).aud).toBe('option');

    expect(claimsOf({}, { nbf: String(NOW) }).nbf).toBe(String(NOW));
    expect(claimsOf({}, { exp: 'later' }).exp).toBe('later');
    expect(claimsOf({}, { ttlSeconds: -120 }).exp).toBe(NOW - 120);
  });

  it('kit: omit removes any claim, including the defaults', () => {
    const issuer = new TestIssuer();
    const payload = decodeJwt(issuer.mint({}, { omit: ['exp', 'oid', 'tid', 'aud', 'nbf'] })).payload;
    for (const name of ['exp', 'oid', 'tid', 'aud', 'nbf']) expect(payload).not.toHaveProperty(name);
    expect(payload).toHaveProperty('sub', 'user-1');
  });

  it('kit: the header option is applied last; an undefined member removes it', () => {
    const issuer = new TestIssuer();
    expect(decodeJwt(issuer.mint({}, { header: { typ: 'JWT' } })).header.typ).toBe('JWT');
    expect(decodeJwt(issuer.mint({}, { header: { kid: undefined } })).header).not.toHaveProperty('kid');
    const relabelled = issuer.mint({}, { header: { kid: 'unknown-kid' } });
    expect(decodeJwt(relabelled).header.kid).toBe('unknown-kid');
    expect(verifiesWith(relabelled, jwkFor(issuer, issuer.activeKid))).toBe(true);
  });

  it('kit: tokens for the agent audience, the approver audience and both at once', () => {
    const issuer = new TestIssuer();
    expect(decodeJwt(issuer.mint()).payload.aud).toBe(AUDIENCE_MCP);
    expect(decodeJwt(issuer.mint({}, { aud: AUDIENCE_APPROVER })).payload.aud).toBe(AUDIENCE_APPROVER);
    expect(decodeJwt(issuer.mint({}, { aud: [AUDIENCE_MCP, AUDIENCE_APPROVER] })).payload.aud).toEqual([
      AUDIENCE_MCP,
      AUDIENCE_APPROVER,
    ]);
  });

  it('kit: two TestIssuer instances share no state', () => {
    const a = new TestIssuer();
    const b = new TestIssuer();
    expect(a.activeKid).not.toBe(b.activeKid);
    expect(a.jwks().keys[0]!.x).not.toBe(b.jwks().keys[0]!.x);
    expect(verifiesWith(a.mint(), jwkFor(b, b.activeKid))).toBe(false);
  });
});

// ─── TestIssuer: pairwise subjects and tenant labels ───

describe('identity kit: pairwise subjects and namespaces', () => {
  it('kit: mintPairwise gives one person different sub values per client and the same person claim (RT-03)', () => {
    const issuer = new TestIssuer();
    const a = decodeJwt(issuer.mintPairwise('person-1', 'client-a')).payload;
    const b = decodeJwt(issuer.mintPairwise('person-1', 'client-b')).payload;
    const again = decodeJwt(issuer.mintPairwise('person-1', 'client-a')).payload;
    const other = decodeJwt(issuer.mintPairwise('person-2', 'client-a')).payload;

    expect(a.sub).not.toBe(b.sub);
    expect(a.oid).toBe('person-1');
    expect(b.oid).toBe('person-1');
    expect(a.client_id).toBe('client-a');
    expect(b.client_id).toBe('client-b');
    expect(again.sub).toBe(a.sub);
    expect(other.sub).not.toBe(a.sub);
    expect(typeof a.sub).toBe('string');
    expect(a.sub).not.toContain('person-1');
  });

  it('kit: mintPairwise uses another person claim when asked, without the default oid', () => {
    const issuer = new TestIssuer();
    const payload = decodeJwt(
      issuer.mintPairwise('p-9', 'client-a', { personClaim: 'employee_id', aud: AUDIENCE_APPROVER }),
    ).payload;
    expect(payload.employee_id).toBe('p-9');
    expect(payload).not.toHaveProperty('oid');
    expect(payload.aud).toBe(AUDIENCE_APPROVER);
  });

  it('kit: two issuers emit the same tenant label under different iss (RT-24)', () => {
    const a = new TestIssuer({ issuer: 'https://idp-a.test.invalid' });
    const b = new TestIssuer({ issuer: 'https://idp-b.test.invalid' });
    const pa = decodeJwt(a.mint()).payload;
    const pb = decodeJwt(b.mint()).payload;
    expect(pa.tid).toBe('tenant-1');
    expect(pb.tid).toBe('tenant-1');
    expect(pa.iss).not.toBe(pb.iss);
  });
});

// ─── TestIssuer: forged tokens ───

describe('identity kit: forged tokens', () => {
  it('kit: forge(alg-none) has alg none and an empty signature', () => {
    const issuer = new TestIssuer();
    const token = issuer.forge('alg-none', { sub: 'mallory' });
    const parts = segments(token);
    expect(parts).toHaveLength(3);
    expect(parts[2]).toBe('');
    expect(decodeSegment(parts[0]!)).toMatchObject({ alg: 'none', kid: issuer.activeKid });
    expect(decodeSegment(parts[1]!)).toMatchObject({ iss: DEFAULT_ISSUER, sub: 'mallory' });
  });

  it('kit: forge(hs256-public-key) is HMAC-SHA256 keyed with the exported public key bytes (IV-4)', () => {
    for (const alg of ['ES256', 'RS256'] as const) {
      const issuer = new TestIssuer({ alg });
      const token = issuer.forge('hs256-public-key');
      const { header, signingInput, signature } = decodeJwt(token);
      expect(header.alg).toBe('HS256');
      const publicPem = createPublicKey({ key: jwkFor(issuer, issuer.activeKid), format: 'jwk' }).export({
        type: 'spki',
        format: 'pem',
      });
      const expected = createHmac('sha256', publicPem).update(signingInput).digest();
      expect(signature.equals(expected)).toBe(true);
    }
  });

  it('kit: forge(bad-signature) keeps the signature length but fails verification', () => {
    const issuer = new TestIssuer();
    const token = issuer.forge('bad-signature');
    expect(decodeJwt(token).header.alg).toBe('ES256');
    expect(decodeJwt(token).signature).toHaveLength(64);
    expect(verifiesWith(token, jwkFor(issuer, issuer.activeKid))).toBe(false);
  });

  it('kit: forge(der-signature) carries a DER-encoded ES256 signature that only DER mode accepts', () => {
    const issuer = new TestIssuer();
    const token = issuer.forge('der-signature');
    const { signingInput, signature } = decodeJwt(token);
    const key = createPublicKey({ key: jwkFor(issuer, issuer.activeKid), format: 'jwk' });
    expect(signature[0]).toBe(0x30);
    expect(signature.length).not.toBe(64);
    expect(verify('sha256', Buffer.from(signingInput), { key, dsaEncoding: 'der' }, signature)).toBe(true);
    expect(verifiesWith(token, jwkFor(issuer, issuer.activeKid))).toBe(false);
    expect(() => new TestIssuer({ alg: 'RS256' }).forge('der-signature')).toThrow(/EC/);
  });

  it('kit: forge(invalid-base64url) has a $ in the payload segment that Node silently drops, and a valid signature', () => {
    const issuer = new TestIssuer();
    const token = issuer.forge('invalid-base64url', { sub: 'lax' });
    const [header, payload, signature] = segments(token) as [string, string, string];
    expect(header).toMatch(SEGMENT);
    expect(signature).toMatch(SEGMENT);
    expect(payload).toContain('$');
    expect(payload).not.toMatch(SEGMENT);
    // What a lax verifier sees: the decoder drops `$`, and the signature covers the raw segments.
    expect(decodeSegment(payload)).toMatchObject({ sub: 'lax' });
    expect(verifiesWith(token, jwkFor(issuer, issuer.activeKid))).toBe(true);
  });

  it('kit: forge(two-segments) drops the signature segment', () => {
    const token = new TestIssuer().forge('two-segments');
    const parts = segments(token);
    expect(parts).toHaveLength(2);
    expect(decodeSegment(parts[1]!)).toMatchObject({ sub: 'user-1' });
  });

  it('kit: forge(crit-header) and forge(jku-header) are validly signed apart from the extra header', () => {
    const issuer = new TestIssuer();
    const crit = issuer.forge('crit-header');
    const critHeader = decodeJwt(crit).header;
    expect(Array.isArray(critHeader.crit)).toBe(true);
    const [critName] = critHeader.crit as string[];
    expect(critHeader).toHaveProperty([critName!]);
    expect(verifiesWith(crit, jwkFor(issuer, issuer.activeKid))).toBe(true);

    const jku = issuer.forge('jku-header');
    const jkuUrl = decodeJwt(jku).header.jku as string;
    expect(new URL(jkuUrl).hostname.endsWith('.invalid')).toBe(true);
    expect(verifiesWith(jku, jwkFor(issuer, issuer.activeKid))).toBe(true);

    const pointed = issuer.forge('jku-header', {}, { header: { jku: 'http://127.0.0.1:9/keys' } });
    expect(decodeJwt(pointed).header.jku).toBe('http://127.0.0.1:9/keys');
  });

  it('kit: forge(oversize) is longer than 16 KiB and validly signed', () => {
    const issuer = new TestIssuer();
    const token = issuer.forge('oversize');
    expect(token.length).toBeGreaterThan(16 * 1024);
    expect(verifiesWith(token, jwkFor(issuer, issuer.activeKid))).toBe(true);
  });

  it('kit: forge() honours claims and mint options, and refuses an unknown kind', () => {
    const issuer = new TestIssuer();
    const payload = decodeJwt(issuer.forge('bad-signature', { sub: 'x' }, { aud: AUDIENCE_APPROVER, omit: ['oid'] })).payload;
    expect(payload).toMatchObject({ sub: 'x', aud: AUDIENCE_APPROVER });
    expect(payload).not.toHaveProperty('oid');
    expect(() => issuer.forge('nope' as ForgeKind)).toThrow(/unknown kind/);
  });

  it('kit: signSegments() signs arbitrary segments with the active key', () => {
    const issuer = new TestIssuer();
    const header = Buffer.from(JSON.stringify({ alg: 'ES256', kid: issuer.activeKid })).toString('base64url');
    const payload = Buffer.from('[1,2,3]').toString('base64url');
    const token = issuer.signSegments(header, payload);
    expect(token.startsWith(`${header}.${payload}.`)).toBe(true);
    expect(verifiesWith(token, jwkFor(issuer, issuer.activeKid))).toBe(true);
  });
});

// ─── Delegation chains ───

describe('identity kit: actChain', () => {
  function hops(chain: Record<string, unknown> | undefined): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    for (let hop = chain; hop; hop = hop.act as Record<string, unknown> | undefined) out.push(hop);
    return out;
  }

  it('kit: actChain(9) nests nine act objects, nearest actor first (T-S2)', () => {
    const chain = actChain(9);
    const list = hops(chain);
    expect(list).toHaveLength(9);
    expect(list.map((h) => h.sub)).toEqual(Array.from({ length: 9 }, (_, i) => `agent-${i + 1}`));
    for (const hop of list) expect(hop.iss).toBe(DEFAULT_ISSUER);
    expect(list[8]).not.toHaveProperty('act');
    expect(hops(actChain(8))).toHaveLength(8);
  });

  it('kit: actChain(3, { issuerless: [1] }) has no iss on the second hop', () => {
    const list = hops(actChain(3, { issuerless: [1], issuer: 'https://other.test.invalid' }));
    expect(list).toHaveLength(3);
    expect(list[0]!.iss).toBe('https://other.test.invalid');
    expect(list[1]).not.toHaveProperty('iss');
    expect(list[2]!.iss).toBe('https://other.test.invalid');
  });

  it('kit: actChain subjectBytes sets every hop subject to that many bytes; depth 0 is undefined', () => {
    for (const hop of hops(actChain(2, { subjectBytes: 257 }))) {
      expect(Buffer.byteLength(hop.sub as string, 'utf8')).toBe(257);
    }
    expect(Buffer.byteLength(hops(actChain(1, { subjectBytes: 3 }))[0]!.sub as string)).toBe(3);
    expect(actChain(0)).toBeUndefined();
    expect(() => actChain(-1)).toThrow(RangeError);
    expect(() => actChain(1.5)).toThrow(RangeError);
    expect(() => actChain(1, { subjectBytes: 0 })).toThrow(RangeError);
  });

  it('kit: an actChain goes straight into a minted token', () => {
    const payload = decodeJwt(new TestIssuer().mint({ act: actChain(2) })).payload;
    expect(hops(payload.act as Record<string, unknown>)).toHaveLength(2);
  });
});

// ─── Canary ───

class Holder {
  readonly label: string;
  hidden = '';
  constructor(label: string) {
    this.label = label;
  }
  get derived(): string {
    return `derived-${this.hidden}`;
  }
}

describe('identity kit: canary', () => {
  it('kit: canary newCanary() values are unique and safe in URLs, headers and JSON', () => {
    const values = new Set(Array.from({ length: 50 }, () => newCanary()));
    expect(values.size).toBe(50);
    for (const value of values) {
      expect(value).toMatch(/^[A-Za-z0-9_]{24,}$/);
      expect(encodeURIComponent(value)).toBe(value);
      expect(JSON.stringify(value)).toBe(`"${value}"`);
    }
  });

  it('kit: canary deepContains finds a canary in nested objects and arrays and returns the path', () => {
    const c = newCanary();
    expect(deepContains(`x${c}y`, c)).toBe('$');
    expect(deepContains({ a: { b: [1, { c: `pre-${c}` }] } }, c)).toBe('$.a.b[1].c');
    expect(deepContains({ 'odd key': [c] }, c)).toBe('$["odd key"][0]');
    expect(deepContains({ [c]: 1 }, c)).toMatch(/<key>$/);
  });

  it('kit: canary deepContains looks inside Map keys and values and Set members', () => {
    const c = newCanary();
    expect(deepContains(new Map([[c, 1]]), c)).toBe('$<Map key #0>');
    expect(deepContains(new Map([['k', { deep: c }]]), c)).toBe('$<Map value #0>.deep');
    expect(deepContains(new Map([[{ objKey: c }, 'v']]), c)).toBe('$<Map key #0>.objKey');
    expect(deepContains(new Set(['a', `${c}!`]), c)).toBe('$<Set #1>');
  });

  it('kit: canary deepContains reads Buffer, Uint8Array and ArrayBuffer bytes as UTF-8, only within the view', () => {
    const c = newCanary();
    expect(deepContains({ body: Buffer.from(`{"t":"${c}"}`) }, c)).toBe('$.body<bytes>');
    expect(deepContains(new TextEncoder().encode(c), c)).toBe('$<bytes>');
    expect(deepContains(new TextEncoder().encode(c).buffer, c)).toBe('$<bytes>');
    expect(deepContains(new DataView(new TextEncoder().encode(c).buffer), c)).toBe('$<bytes>');

    // A view shares its backing memory with neighbours (as pooled Buffers do): their bytes must not count.
    const backing = Buffer.from(`clean${c}`);
    const clean = backing.subarray(0, 5);
    expect(clean.buffer).toBe(backing.buffer);
    expect(deepContains(clean, c)).toBeUndefined();
    expect(deepContains(backing, c)).toBe('$<bytes>');
  });

  it('kit: canary deepContains reads Headers, URL, URLSearchParams, Request and Error message, stack and cause', () => {
    const c = newCanary();
    expect(deepContains(new Headers({ authorization: `Bearer ${c}` }), c)).toBe('$.get("authorization")');
    expect(deepContains(new Headers({ [`x-${c}`]: '1' }), c)).toBe('$<header name>');
    expect(deepContains(new URL(`https://h.test.invalid/p?t=${c}`), c)).toBe('$.href');
    expect(deepContains(new URLSearchParams({ t: c }), c)).toBe('$.get("t")');
    expect(deepContains(new URLSearchParams({ [c]: '' }), c)).toBe('$<param name>');

    const request = new Request('https://h.test.invalid/mcp', { headers: { authorization: `Bearer ${c}` } });
    expect(deepContains({ http: { req: request } }, c)).toBe('$.http.req.headers.get("authorization")');

    expect(deepContains(new Error(`failed for ${c}`), c)).toMatch(/^\$\.(message|stack)$/);
    const viaStack = new Error('plain');
    viaStack.stack = `Error: plain\n    at ${c}`;
    expect(deepContains(viaStack, c)).toBe('$.stack');
    expect(deepContains(new Error('outer', { cause: { inner: c } }), c)).toBe('$.cause.inner');
  });

  it('kit: canary deepContains reads class instances: fields, non-enumerable and symbol keys, prototype getters', () => {
    const c = newCanary();
    expect(deepContains(new Holder(c), c)).toBe('$.label');

    const viaGetter = new Holder('safe');
    viaGetter.hidden = '';
    Object.defineProperty(viaGetter, 'hidden', { value: c, enumerable: false });
    expect(deepContains(viaGetter, c)).toMatch(/^\$\.(hidden|derived)$/);

    const symbolKey = Symbol('slot');
    expect(deepContains({ [symbolKey]: { v: c } }, c)).toBe('$[Symbol(slot)].v');

    const throwing = Object.create({
      get broken(): string {
        throw new Error('getter failed');
      },
    }) as object;
    expect(deepContains(throwing, c)).toBeUndefined();

    const fn = Object.assign(() => undefined, { secret: c });
    expect(deepContains({ fn }, c)).toBe('$.fn.secret');
  });

  it('kit: canary deepContains survives cycles and returns undefined when absent', () => {
    const c = newCanary();
    const a: Record<string, unknown> = { name: 'a' };
    const b: Record<string, unknown> = { name: 'b', a };
    a.b = b;
    a.self = a;
    a.list = [a, b, new Map([[a, b]]), new Set([b])];
    expect(deepContains(a, c)).toBeUndefined();
    b.leak = c;
    expect(deepContains(a, c)).toBeDefined();

    for (const value of [undefined, null, 0, 1n, true, Symbol('s'), new Date(0), /re/, Promise.resolve(c), new WeakMap()]) {
      expect(deepContains(value, c)).toBeUndefined();
    }
    expect(deepContains(Symbol(c), c)).toBe('$');
    expect(deepContains(new RegExp(c), c)).toBe('$.source');
  });

  it('kit: canary deepContains refuses an empty needle and an object graph past its budget', () => {
    expect(() => deepContains({}, '')).toThrow(TypeError);
    let chain: Record<string, unknown> = {};
    for (let i = 0; i < 300_000; i++) chain = { next: chain };
    expect(() => deepContains(chain, newCanary())).toThrow(/objects/);
  });

  it('kit: canary expectNoCanary throws with the path when present and passes when absent', () => {
    const c = newCanary();
    expect(() => expectNoCanary({ ok: true, list: ['x'] }, c)).not.toThrow();
    expect(() => expectNoCanary({ ctx: { args: [c] } }, c)).toThrow('$.ctx.args[0]');
  });
});

// ─── Loopback issuer server ───

describe('identity kit: issuer server', () => {
  let server: IssuerServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  async function start(): Promise<IssuerServer> {
    server = await startIssuerServer();
    return server;
  }

  /** A GET on a brand-new connection (no keep-alive pool), resolving to the status or the socket error code. */
  function freshConnectionGet(url: string): Promise<number | string> {
    return new Promise((resolve) => {
      const req = httpGet(url, { agent: false }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', (err: NodeJS.ErrnoException) => resolve(err.code ?? err.message));
    });
  }

  it('kit: server listens on loopback and serves OIDC discovery per issuer', async () => {
    const s = await start();
    expect(s.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const a = s.addIssuer('a');
    expect(a.issuer).toBe(`${s.origin}/a`);

    const res = await fetch(`${a.issuer}/.well-known/openid-configuration`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);
    expect(await res.json()).toEqual({
      issuer: a.issuer,
      jwks_uri: `${a.issuer}/jwks`,
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['ES256'],
    });
  });

  it('kit: server publishes a configurable subject_types_supported and extra discovery members', async () => {
    const s = await start();
    const pairwise = s.addIssuer('pw', { subjectTypesSupported: ['pairwise'], alg: 'RS256' });
    const bare = s.addIssuer('bare', { discovery: { subject_types_supported: undefined } });
    const slash = s.addIssuer('slash', { discovery: { issuer: `${s.origin}/slash/` } });
    const doc = async (issuer: TestIssuer) =>
      (await (await fetch(`${issuer.issuer}/.well-known/openid-configuration`)).json()) as Record<string, unknown>;

    expect(await doc(pairwise)).toMatchObject({
      subject_types_supported: ['pairwise'],
      id_token_signing_alg_values_supported: ['RS256'],
    });
    expect(await doc(bare)).not.toHaveProperty('subject_types_supported');
    expect((await doc(slash)).issuer).toBe(`${s.origin}/slash/`);
    expect(slash.issuer).toBe(`${s.origin}/slash`);
  });

  it('kit: server JWKS follows rotate and retire, and minted tokens verify against the fetched keys', async () => {
    const s = await start();
    const a = s.addIssuer('a');
    const b = s.addIssuer('b', { alg: 'RS256' });
    const fetchKeys = async (issuer: TestIssuer) =>
      ((await (await fetch(`${issuer.issuer}/jwks`)).json()) as { keys: KitJwk[] }).keys;

    for (const issuer of [a, b]) {
      const token = issuer.mint({}, { aud: AUDIENCE_APPROVER });
      const keys = await fetchKeys(issuer);
      expect(keys).toEqual(issuer.jwks().keys);
      const jwk = keys.find((k) => k.kid === decodeJwt(token).header.kid)!;
      expect(verifiesWith(token, jwk)).toBe(true);
      expect(decodeJwt(token).payload.iss).toBe(issuer.issuer);
    }

    const oldKid = a.activeKid;
    const newKid = a.rotate();
    expect((await fetchKeys(a)).map((k) => k.kid)).toEqual([oldKid, newKid]);
    a.retire(oldKid);
    expect((await fetchKeys(a)).map((k) => k.kid)).toEqual([newKid]);

    // Two issuers on one server emit the same tenant label under different iss (RT-24).
    expect(decodeJwt(a.mint()).payload.tid).toBe(decodeJwt(b.mint()).payload.tid);
  });

  it('kit: server counts discovery and JWKS requests per issuer', async () => {
    const s = await start();
    const a = s.addIssuer('a');
    s.addIssuer('b');
    expect(s.counts('a')).toEqual({ jwks: 0, discovery: 0 });

    await fetch(`${a.issuer}/jwks`);
    await fetch(`${a.issuer}/jwks`);
    await fetch(`${a.issuer}/.well-known/openid-configuration`);
    await fetch(`${s.origin}/a/unknown`);

    expect(s.counts('a')).toEqual({ jwks: 2, discovery: 1 });
    expect(s.counts('b')).toEqual({ jwks: 0, discovery: 0 });
    const snapshot = s.counts('a');
    snapshot.jwks = 99;
    expect(s.counts('a').jwks).toBe(2);
  });

  it('kit: server setUnreachable(true) fails every request at the connection until switched off', async () => {
    const s = await start();
    const a = s.addIssuer('a');
    expect((await fetch(`${a.issuer}/jwks`)).status).toBe(200);

    s.setUnreachable(true);
    // A pooled keep-alive connection and a brand-new connection both fail.
    await expect(fetch(`${a.issuer}/jwks`)).rejects.toThrow(TypeError);
    await expect(fetch(`${a.issuer}/.well-known/openid-configuration`)).rejects.toThrow(TypeError);
    expect(await freshConnectionGet(`${a.issuer}/jwks`)).toMatch(/^E[A-Z]+$/);
    expect(s.counts('a')).toEqual({ jwks: 1, discovery: 0 });

    s.setUnreachable(false);
    expect((await fetch(`${a.issuer}/jwks`)).status).toBe(200);
    expect(await freshConnectionGet(`${a.issuer}/jwks`)).toBe(200);
  });

  it('kit: server setJwksDelayMs delays JWKS answers, counted on arrival, and not discovery', async () => {
    const s = await start();
    const a = s.addIssuer('a');
    s.setJwksDelayMs(80);

    const started = performance.now();
    const pending = Promise.all(Array.from({ length: 5 }, () => fetch(`${a.issuer}/jwks`)));
    const discovery = await fetch(`${a.issuer}/.well-known/openid-configuration`);
    expect(discovery.status).toBe(200);
    const answers = await pending;
    expect(performance.now() - started).toBeGreaterThanOrEqual(70);
    for (const res of answers) expect(res.status).toBe(200);
    expect(s.counts('a').jwks).toBe(5);

    s.setJwksDelayMs(0);
    expect((await fetch(`${a.issuer}/jwks`)).status).toBe(200);
    expect(() => s.setJwksDelayMs(-1)).toThrow(RangeError);
    expect(() => s.setJwksDelayMs(Number.NaN)).toThrow(RangeError);
  });

  it('kit: server redirect override answers 302 to a URL that serves the real document', async () => {
    const s = await start();
    const a = s.addIssuer('a');
    s.setResponseOverride('a', 'redirect');

    const manual = await fetch(`${a.issuer}/jwks`, { redirect: 'manual' });
    expect(manual.status).toBe(302);
    expect(manual.headers.get('location')).toBe(`${a.issuer}/jwks?moved=1`);
    await expect(fetch(`${a.issuer}/jwks`, { redirect: 'error' })).rejects.toThrow(TypeError);

    const followed = await fetch(`${a.issuer}/jwks`);
    expect(followed.status).toBe(200);
    expect(await followed.json()).toEqual(a.jwks());
    expect(s.counts('a').jwks).toBe(4);
  });

  it('kit: server oversize override answers a valid JSON body over 1 MiB', async () => {
    const s = await start();
    const a = s.addIssuer('a');
    s.setResponseOverride('a', 'oversize');

    const res = await fetch(`${a.issuer}/jwks`);
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);
    const text = await res.text();
    expect(Buffer.byteLength(text)).toBeGreaterThan(1024 * 1024);
    expect((JSON.parse(text) as { keys: unknown }).keys).toEqual(a.jwks().keys);
  });

  it('kit: server not-json override answers text/html', async () => {
    const s = await start();
    const a = s.addIssuer('a');
    s.setResponseOverride('a', 'not-json');

    const res = await fetch(`${a.issuer}/jwks`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/html/);
    await expect(res.json()).rejects.toThrow();
  });

  it('kit: server slow override never answers, and close() still resolves', async () => {
    const s = await start();
    const a = s.addIssuer('a');
    s.setResponseOverride('a', 'slow');

    const started = performance.now();
    await expect(fetch(`${a.issuer}/jwks`, { signal: AbortSignal.timeout(150) })).rejects.toMatchObject({
      name: 'TimeoutError',
    });
    expect(performance.now() - started).toBeGreaterThanOrEqual(140);
    expect(s.counts('a').jwks).toBe(1);

    // A request still hanging when the server closes must not keep close() waiting.
    const hanging = fetch(`${a.issuer}/jwks`).catch((err: unknown) => err);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await s.close();
    expect(await hanging).toBeInstanceOf(TypeError);
  });

  it('kit: server overrides apply per issuer and per route, and undefined clears them', async () => {
    const s = await start();
    const a = s.addIssuer('a');
    const b = s.addIssuer('b');
    const type = async (url: string) => (await fetch(url)).headers.get('content-type') ?? '';
    const discoveryOf = (issuer: TestIssuer) => `${issuer.issuer}/.well-known/openid-configuration`;

    s.setResponseOverride('a', 'not-json');
    expect(await type(`${a.issuer}/jwks`)).toMatch(/^text\/html/);
    expect(await type(discoveryOf(a))).toMatch(/^application\/json/);
    expect(await type(`${b.issuer}/jwks`)).toMatch(/^application\/json/);

    s.setResponseOverride('a', 'not-json', 'discovery');
    expect(await type(discoveryOf(a))).toMatch(/^text\/html/);

    s.setResponseOverride('a', undefined);
    s.setResponseOverride('a', undefined, 'discovery');
    expect(await type(`${a.issuer}/jwks`)).toMatch(/^application\/json/);
    expect(await type(discoveryOf(a))).toMatch(/^application\/json/);
  });

  it('kit: server answers 404 for unknown paths and issuers and 405 for other methods', async () => {
    const s = await start();
    const a = s.addIssuer('a');

    for (const path of ['/', '/a', '/a/', '/nope/jwks', '/a/jwks/extra', '//a/jwks', '/a/.well-known/oauth-authorization-server']) {
      expect((await fetch(`${s.origin}${path}`)).status).toBe(404);
    }
    const post = await fetch(`${a.issuer}/jwks`, { method: 'POST', body: '{}' });
    expect(post.status).toBe(405);
    expect(post.headers.get('allow')).toBe('GET');
    expect(s.counts('a')).toEqual({ jwks: 0, discovery: 0 });
  });

  it('kit: server refuses bad or duplicate issuer names, unknown names and unknown switches', async () => {
    const s = await start();
    s.addIssuer('a');
    expect(() => s.addIssuer('a')).toThrow(/already exists/);
    for (const name of ['', 'a/b', 'a b', '..', 'x'.repeat(65)]) expect(() => s.addIssuer(name)).toThrow(/name/);
    expect(() => s.counts('missing')).toThrow(/unknown issuer/);
    expect(() => s.setResponseOverride('missing', 'slow')).toThrow(/unknown issuer/);
    expect(() => s.setResponseOverride('a', 'teapot' as 'slow')).toThrow(/override/);
    expect(() => s.setResponseOverride('a', 'slow', 'token' as 'jwks')).toThrow(/route/);
  });

  it('kit: server close() resolves, frees the port and is idempotent', async () => {
    const s = await start();
    const a = s.addIssuer('a');
    await fetch(`${a.issuer}/jwks`);
    const port = Number(new URL(s.origin).port);

    await s.close();
    await s.close();
    await expect(fetch(`${a.issuer}/jwks`)).rejects.toThrow(TypeError);
    expect(() => s.addIssuer('b')).toThrow(/closed/);

    const reuse = createServer();
    await new Promise<void>((resolve, reject) => {
      reuse.once('error', reject);
      reuse.listen(port, '127.0.0.1', resolve);
    });
    await new Promise<void>((resolve) => reuse.close(() => resolve()));
  });

  it('kit: the module exports the Phase 18 contract names (IA-6)', () => {
    for (const name of ['TestIssuer', 'startIssuerServer', 'actChain', 'toVerifiedToken', 'AUDIENCE_MCP', 'AUDIENCE_APPROVER']) {
      expect(kit).toHaveProperty(name);
    }
  });
});

// ─── Adapter-shaped verified token ───

describe('identity kit: toVerifiedToken', () => {
  it('kit: toVerifiedToken returns the adapter-shaped object built from a freshly minted token', () => {
    const issuer = new TestIssuer();
    const v = toVerifiedToken(issuer, { sub: 'u', act: actChain(2) });
    const { payload } = decodeJwt(v.token);

    expect(payload.sub).toBe('u');
    expect(v.clientId).toBe('app-a');
    expect(v.scopes).toEqual(['mcp']);
    expect(v.expiresAt).toBe(payload.exp);
    expect(v.resource).toBeInstanceOf(URL);
    expect(v.resource?.href).toBe(AUDIENCE_MCP);
    expect(v.extra).toEqual({ iss: DEFAULT_ISSUER, sub: 'u', act: actChain(2), aud: AUDIENCE_MCP, claims: payload });
    expect(v.extra).not.toHaveProperty('tenant');
    expect(Object.isFrozen(v.extra.claims)).toBe(true);
    expect(toVerifiedToken(issuer).token).not.toBe(toVerifiedToken(issuer).token);
  });

  it('kit: toVerifiedToken sets resource only when aud is one URL string or a one-element array', () => {
    const issuer = new TestIssuer();
    const resourceOf = (aud: unknown) => toVerifiedToken(issuer, {}, { aud }).resource?.href;

    expect(resourceOf(AUDIENCE_APPROVER)).toBe(AUDIENCE_APPROVER);
    expect(resourceOf([AUDIENCE_APPROVER])).toBe(AUDIENCE_APPROVER);
    expect(resourceOf([AUDIENCE_MCP, AUDIENCE_APPROVER])).toBeUndefined();
    expect(resourceOf('not a url')).toBeUndefined();
    expect(resourceOf(['not a url'])).toBeUndefined();
    expect(resourceOf(42)).toBeUndefined();
    expect(resourceOf([])).toBeUndefined();
    expect(toVerifiedToken(issuer, {}, { omit: ['aud'] }).resource).toBeUndefined();

    const multi = toVerifiedToken(issuer, {}, { aud: [AUDIENCE_MCP, AUDIENCE_APPROVER] });
    expect(multi.extra.aud).toEqual([AUDIENCE_MCP, AUDIENCE_APPROVER]);
  });

  it('kit: toVerifiedToken takes clientId, scopes and tenantClaim overrides and reads azp and scp like the adapter', () => {
    const issuer = new TestIssuer();

    const overridden = toVerifiedToken(issuer, {}, { clientId: 'override', scopes: ['a', 'b'], tenantClaim: 'tid' });
    expect(overridden.clientId).toBe('override');
    expect(overridden.scopes).toEqual(['a', 'b']);
    expect(overridden.extra.tenant).toBe('tenant-1');
    expect(decodeJwt(overridden.token).payload.client_id).toBe('app-a');

    expect(toVerifiedToken(issuer, { scope: 'x y  z' }).scopes).toEqual(['x', 'y', 'z']);
    expect(toVerifiedToken(issuer, { scp: ['r', 'w', 7] }, { omit: ['scope'] }).scopes).toEqual(['r', 'w']);
    expect(toVerifiedToken(issuer, { scp: 'r w' }, { omit: ['scope'] }).scopes).toEqual(['r', 'w']);
    expect(toVerifiedToken(issuer, {}, { omit: ['scope'] }).scopes).toEqual([]);
    expect(toVerifiedToken(issuer, { azp: 'az' }, { omit: ['client_id'] }).clientId).toBe('az');
    expect(toVerifiedToken(issuer, { client_id: 5 }).clientId).toBe('');
    expect(toVerifiedToken(issuer, {}, { exp: 'later' }).expiresAt).toBeUndefined();
    expect(toVerifiedToken(issuer, {}, { tenantClaim: 'tid', omit: ['tid'] }).extra).toHaveProperty('tenant', undefined);
  });

  it('kit: toVerifiedToken output can be changed by a test without touching the claims', () => {
    const issuer = new TestIssuer();
    const scopes = ['mcp'] as const;
    const v = toVerifiedToken(issuer, {}, { scopes });
    v.scopes.push('extra');
    expect(scopes).toEqual(['mcp']);
    expect(() => {
      (v.extra.claims as Record<string, unknown>).sub = 'changed';
    }).toThrow(TypeError);
  });
});
