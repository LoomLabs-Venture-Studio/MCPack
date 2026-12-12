/**
 * Identity limits (Q4g; contracts draft §7; 20-07a): ID-L-1 to ID-L-14, the
 * one check every principal from outside passes, and MCPack's own principals
 * too. Each limit is tested at its edge: at the limit passes, one over is
 * refused, and a multibyte UTF-8 character sits at the edge (bytes, never
 * characters, are counted).
 *
 * A principal over a limit is refused (undefined), never cut down, and the
 * caller's `onOverLimit` runs once; a malformed one is refused as an unusable
 * principal is, silently. Every admitted principal is a checked, deep-frozen
 * copy of the input's own fields, and passes again without a copy.
 *
 * Every surrogate here is written as a `\u` escape, never as a raw character.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OAuthError } from '@modelcontextprotocol/server';
import { PERSISTED_LIMITS } from '../src/contracts.js';
import type { Principal, VerifiedToken } from '../src/contracts.js';
import { snapshotIdentityConfig } from '../src/identity/config.js';
import { admitPrincipal, isAdmittedPrincipal, scopesWithinLimits } from '../src/identity/limits.js';
import { createIdentityRuntime, isUsablePrincipal } from '../src/identity/resolver.js';
import { createStaticPrincipal } from '../src/identity/static.js';
import { unreadablePrincipals } from './support/gate-harness.js';
import { AUDIENCE_APPROVER, AUDIENCE_MCP } from './support/identity-kit.js';

afterEach(() => {
  vi.restoreAllMocks();
});

const E_ACUTE = 'é'; // 2 UTF-8 bytes
const EMOJI = '😀'; // 4 UTF-8 bytes, one valid pair
const LONES: readonly string[] = ['\ud800', '\udfff', '\udc00\ud800', 'x\ud83d'];

/** A string of exactly `bytes` UTF-8 bytes, ending in `tail` (multibyte at the edge). */
function bytesOf(bytes: number, tail = ''): string {
  const tailBytes = Buffer.byteLength(tail, 'utf8');
  const out = 'a'.repeat(bytes - tailBytes) + tail;
  expect(Buffer.byteLength(out, 'utf8')).toBe(bytes);
  return out;
}

/** A plain principal of every field, as a custom resolver might build one; overrides replace fields. */
function input(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'verified',
    issuer: 'https://issuer.test.invalid',
    subject: 'alice',
    clientId: 'app',
    tenant: 'corp/acme',
    delegation: [{ subject: 'agent', issuer: 'https://agent.test.invalid' }],
    scopes: ['mcp', 'read'],
    quotaKey: '["bk"]',
    userKey: '["uk"]',
    tokenExpiresAt: 1_800_000_000,
    claims: { dept: 'finance', level: 3, admin: false },
    ...overrides,
  };
}

/** The outcome of admitting `value` (frozen at the top level): the copy, 'over' (onOverLimit ran) or 'unusable'. */
function outcome(value: Record<string, unknown>): Principal | 'over' | 'unusable' {
  const onOverLimit = vi.fn();
  const admitted = admitPrincipal(Object.freeze(value), onOverLimit);
  if (admitted !== undefined) {
    expect(onOverLimit).not.toHaveBeenCalled();
    return admitted;
  }
  expect(onOverLimit.mock.calls.length).toBeLessThanOrEqual(1);
  return onOverLimit.mock.calls.length === 1 ? 'over' : 'unusable';
}

/** At the limit, admitted; one byte or item over, refused as over the limit. */
function expectEdge(at: Record<string, unknown>, over: Record<string, unknown>): void {
  expect(outcome(input(at))).toMatchObject({ kind: 'verified' });
  expect(outcome(input(over))).toBe('over');
}

/** `count` scopes whose JSON text is exactly `jsonBytes` UTF-8 bytes; the first `count - 1` are `filler`, the last is padded. */
function scopesOfJson(jsonBytes: number, filler: string, count: number, tail = ''): string[] {
  const head = Array.from({ length: count - 1 }, () => filler);
  const without = Buffer.byteLength(JSON.stringify([...head, '']), 'utf8');
  const last = bytesOf(jsonBytes - without, tail);
  const scopes = [...head, last];
  expect(Buffer.byteLength(JSON.stringify(scopes), 'utf8')).toBe(jsonBytes);
  return scopes;
}

// ─── ID-L-1 to ID-L-3: the three scope limits ──────────────────────────────────

describe('ID-L-1 to ID-L-3: the scope limits', () => {
  it('the eight signed limits are in PERSISTED_LIMITS', () => {
    expect(PERSISTED_LIMITS).toMatchObject({
      principalScopes: 128,
      scopeBytes: 256,
      principalScopesBytes: 4096,
      issuerBytes: 2048,
      tenantBytes: 289,
      principalKeyBytes: 2048,
      principalClaims: 64,
      claimNameBytes: 256,
    });
  });

  it('ID-L-1: 128 scopes pass and 129 are refused', () => {
    const scopes = (n: number): string[] => Array.from({ length: n }, (_, i) => `s${i}`);
    expectEdge({ scopes: scopes(128) }, { scopes: scopes(129) });
    expect(scopesWithinLimits(scopes(128))).toBe(true);
    expect(scopesWithinLimits(scopes(129))).toBe(false);
  });

  it('ID-L-2: a 256-byte scope passes and a 257-byte one is refused, multibyte at the edge', () => {
    expectEdge({ scopes: [bytesOf(256)] }, { scopes: [bytesOf(257)] });
    expectEdge({ scopes: ['mcp', bytesOf(256, E_ACUTE)] }, { scopes: ['mcp', bytesOf(257, E_ACUTE)] });
    expectEdge({ scopes: [bytesOf(256, EMOJI)] }, { scopes: [bytesOf(257, EMOJI)] });
    expect(scopesWithinLimits([bytesOf(256, EMOJI)])).toBe(true);
    expect(scopesWithinLimits([bytesOf(257, EMOJI)])).toBe(false);
  });

  it('ID-L-3: scopes whose JSON is 4,096 bytes pass and 4,097 are refused, multibyte at the edge', () => {
    expectEdge({ scopes: scopesOfJson(4096, 'x'.repeat(200), 20) }, { scopes: scopesOfJson(4097, 'x'.repeat(200), 20) });
    expectEdge(
      { scopes: scopesOfJson(4096, 'x'.repeat(200), 20, E_ACUTE) },
      { scopes: scopesOfJson(4097, 'x'.repeat(200), 20, E_ACUTE) },
    );
    expect(scopesWithinLimits(scopesOfJson(4096, 'x'.repeat(200), 20))).toBe(true);
    expect(scopesWithinLimits(scopesOfJson(4097, 'x'.repeat(200), 20))).toBe(false);
  });

  it('ID-L-3: escapes that grow the JSON count: quotes and control characters', () => {
    // 120 quotes are 120 bytes as a scope and 240 as JSON (each is written \").
    const quotes = '"'.repeat(120);
    expectEdge({ scopes: scopesOfJson(4096, quotes, 17) }, { scopes: scopesOfJson(4097, quotes, 17) });
    // \u0001 is one byte as a scope and six as JSON (\u0001): 16 of them in each of 64 scopes is 1,024 raw bytes in all.
    const controls = '\u0001'.repeat(16);
    const grown = Array.from({ length: 64 }, () => controls);
    expect(grown.join('').length).toBeLessThan(PERSISTED_LIMITS.principalScopesBytes);
    expect(Buffer.byteLength(JSON.stringify(grown), 'utf8')).toBeGreaterThan(PERSISTED_LIMITS.principalScopesBytes);
    expect(outcome(input({ scopes: grown }))).toBe('over');
  });
});

// ─── ID-L-4 to ID-L-8: the other byte limits ───────────────────────────────────

describe('ID-L-4 to ID-L-8: the other byte limits', () => {
  it('ID-L-4: an issuer of 2,048 bytes passes and 2,049 is refused, multibyte at the edge', () => {
    expectEdge({ issuer: bytesOf(2048) }, { issuer: bytesOf(2049) });
    expectEdge({ issuer: bytesOf(2048, E_ACUTE) }, { issuer: bytesOf(2049, E_ACUTE) });
  });

  it('ID-L-5: a tenant of 289 bytes passes and 290 is refused, multibyte at the edge', () => {
    expectEdge({ tenant: bytesOf(289) }, { tenant: bytesOf(290) });
    expectEdge({ tenant: bytesOf(289, EMOJI) }, { tenant: bytesOf(290, EMOJI) });
  });

  it('ID-L-6: quotaKey and userKey of 2,048 bytes pass and 2,049 are refused, multibyte at the edge', () => {
    expectEdge({ quotaKey: bytesOf(2048) }, { quotaKey: bytesOf(2049) });
    expectEdge({ userKey: bytesOf(2048, E_ACUTE) }, { userKey: bytesOf(2049, E_ACUTE) });
  });

  it('ID-L-7: subject, clientId, a hop subject and a hop issuer of 256 bytes pass, 257 are refused', () => {
    expectEdge({ subject: bytesOf(256, EMOJI) }, { subject: bytesOf(257, EMOJI) });
    expectEdge({ clientId: bytesOf(256) }, { clientId: bytesOf(257) });
    expectEdge({ delegation: [{ subject: bytesOf(256, E_ACUTE) }] }, { delegation: [{ subject: bytesOf(257, E_ACUTE) }] });
    expectEdge({ delegation: [{ subject: 'a', issuer: bytesOf(256) }] }, { delegation: [{ subject: 'a', issuer: bytesOf(257) }] });
  });

  it('ID-L-8: 8 delegation hops pass and 9 are refused', () => {
    const hops = (n: number) => Array.from({ length: n }, (_, i) => ({ subject: `agent-${i}` }));
    expectEdge({ delegation: hops(8) }, { delegation: hops(9) });
  });
});

// ─── ID-L-9: claims ────────────────────────────────────────────────────────────

describe('ID-L-9: claims', () => {
  const claims = (n: number): Record<string, number> => Object.fromEntries(Array.from({ length: n }, (_, i) => [`c${i}`, i]));

  it('64 claims pass and 65 are refused', () => {
    expectEdge({ claims: claims(64) }, { claims: claims(65) });
  });

  it('a 256-byte claim name passes and 257 is refused, multibyte at the edge', () => {
    expectEdge({ claims: { [bytesOf(256)]: 'x' } }, { claims: { [bytesOf(257)]: 'x' } });
    expectEdge({ claims: { [bytesOf(256, EMOJI)]: 'x' } }, { claims: { [bytesOf(257, EMOJI)]: 'x' } });
  });

  it('a 256-byte claim value passes and 257 is refused', () => {
    expectEdge({ claims: { dept: bytesOf(256, E_ACUTE) } }, { claims: { dept: bytesOf(257, E_ACUTE) } });
  });

  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['null', null],
    ['an object', { nested: true }],
    ['an array', ['a']],
    ['undefined', undefined],
  ])('a claim value that is %s is refused as unusable', (_label, value) => {
    expect(outcome(input({ claims: { dept: value } }))).toBe('unusable');
  });

  it('claims that are not an object are refused; absent claims stay absent', () => {
    expect(outcome(input({ claims: ['dept'] }))).toBe('unusable');
    expect(outcome(input({ claims: 'dept' }))).toBe('unusable');
    const admitted = outcome(input({ claims: undefined })) as Principal;
    expect(Object.hasOwn(admitted, 'claims')).toBe(false);
  });
});

// ─── ID-L-10: the other fields' shapes ─────────────────────────────────────────

describe('ID-L-10: malformed principals are refused as unusable, silently', () => {
  it.each([
    ['a non-finite tokenExpiresAt', { tokenExpiresAt: Number.POSITIVE_INFINITY }],
    ['a NaN tokenExpiresAt', { tokenExpiresAt: Number.NaN }],
    ['a string tokenExpiresAt', { tokenExpiresAt: '1800000000' }],
    ['another kind', { kind: 'admin' }],
    ['an empty issuer', { issuer: '' }],
    ['an empty subject', { subject: '' }],
    ['a missing subject', { subject: undefined }],
    ['an empty quotaKey', { quotaKey: '' }],
    ['a missing userKey', { userKey: undefined }],
    ['a number clientId', { clientId: 7 }],
    ['a number tenant', { tenant: 7 }],
    ['scopes that are not an array', { scopes: 'mcp' }],
    ['a scope that is not a string', { scopes: ['mcp', 1] }],
    ['delegation that is not an array', { delegation: 'none' }],
    ['a hop that is a bare string', { delegation: ['agent'] }],
    ['a hop that is an array', { delegation: [['agent']] }],
    ['a hop without a subject', { delegation: [{ issuer: 'i' }] }],
    ['a hop with an empty issuer', { delegation: [{ subject: 'a', issuer: '' }] }],
  ])('%s', (_label, overrides) => {
    expect(outcome(input(overrides))).toBe('unusable');
  });

  it('ID-L-10: a sparse scopes array is refused, and a hole is never read through the prototype', () => {
    const sparse: string[] = ['mcp'];
    sparse[2] = 'read';
    expect(outcome(input({ scopes: sparse }))).toBe('unusable');
    const proto = Array.prototype as unknown as Record<string, unknown>;
    proto['1'] = 'polluted';
    try {
      expect(outcome(input({ scopes: sparse }))).toBe('unusable');
    } finally {
      delete proto['1'];
    }
  });

  it('ID-L-10: a sparse delegation array is refused', () => {
    const sparse: unknown[] = [];
    sparse[1] = { subject: 'a' };
    expect(outcome(input({ delegation: sparse }))).toBe('unusable');
  });

  it('ID-L-10: an array of a billion slots is refused by its length, before any slot is read', () => {
    const huge = new Array<string>(1_000_000_000);
    expect(outcome(input({ scopes: huge }))).toBe('over');
    expect(outcome(input({ delegation: huge }))).toBe('over');
  });

  it('anything but an object is refused, silently; a plain object within every limit, frozen or not, is admitted as a checked, deep-frozen copy (20-RV-2, m8)', () => {
    const onOverLimit = vi.fn();
    for (const value of [undefined, null, 'principal', 7, [], Object.freeze([])]) {
      expect(admitPrincipal(value, onOverLimit)).toBeUndefined();
    }
    expect(onOverLimit).not.toHaveBeenCalled();
    for (const source of [input(), Object.freeze(input())]) {
      const admitted = admitPrincipal(source, onOverLimit)!;
      expect(admitted).toEqual(input());
      expect(admitted).not.toBe(source);
      expect(isAdmittedPrincipal(admitted)).toBe(true);
      expect(Object.isFrozen(admitted)).toBe(true);
    }
    expect(onOverLimit).not.toHaveBeenCalled();
  });

  it('inherited fields are never read', () => {
    const proto = Object.create(input()) as object;
    expect(admitPrincipal(Object.freeze(Object.create(proto)))).toBeUndefined();
  });
});

// ─── ID-L-16: the lower edges (the plan check's m9) ───────────────────────────────

describe('ID-L-16: the lower edges: a required string of one byte passes and an empty one is refused; kind is verified or static', () => {
  it.each([
    ['issuer', (v: string) => ({ issuer: v })],
    ['subject', (v: string) => ({ subject: v })],
    ['quotaKey', (v: string) => ({ quotaKey: v })],
    ['userKey', (v: string) => ({ userKey: v })],
    ['a hop subject', (v: string) => ({ delegation: [{ subject: v }] })],
    ['a hop issuer', (v: string) => ({ delegation: [{ subject: 'a', issuer: v }] })],
  ])('%s: one byte passes, empty is refused as unusable', (_field, put) => {
    expect(outcome(input(put('a')))).toMatchObject({ kind: 'verified' });
    expect(outcome(input(put('')))).toBe('unusable');
  });

  it('kind: verified and static pass; any other value, or none, is refused as unusable', () => {
    expect(outcome(input({ kind: 'verified' }))).toMatchObject({ kind: 'verified' });
    expect(outcome(input({ kind: 'static' }))).toMatchObject({ kind: 'static' });
    for (const kind of ['admin', '', 'Verified', 'static ', 1, null, undefined]) expect(outcome(input({ kind }))).toBe('unusable');
  });

  it('the optional strings have no lower edge: an empty clientId, tenant or scope is admitted as it is (draft §7 sets only their maximum)', () => {
    expect(outcome(input({ clientId: '', tenant: '', scopes: [''] }))).toMatchObject({ clientId: '', tenant: '', scopes: [''] });
  });
});

// ─── ID-L-11: lone surrogates ──────────────────────────────────────────────────

describe('ID-L-11: a lone surrogate in any string is refused; a valid pair passes', () => {
  const FIELDS: ReadonlyArray<readonly [string, (v: string) => Record<string, unknown>]> = [
    ['issuer', (v) => ({ issuer: `https://i/${v}` })],
    ['subject', (v) => ({ subject: `alice${v}` })],
    ['clientId', (v) => ({ clientId: `app${v}` })],
    ['tenant', (v) => ({ tenant: `corp/${v}` })],
    ['quotaKey', (v) => ({ quotaKey: `bk${v}` })],
    ['userKey', (v) => ({ userKey: `uk${v}` })],
    ['a hop subject', (v) => ({ delegation: [{ subject: `agent${v}` }] })],
    ['a hop issuer', (v) => ({ delegation: [{ subject: 'agent', issuer: `i${v}` }] })],
    ['a scope', (v) => ({ scopes: ['mcp', `read${v}`] })],
    ['a claim name', (v) => ({ claims: { [`dept${v}`]: 'finance' } })],
    ['a claim value', (v) => ({ claims: { dept: `finance${v}` } })],
  ];

  it.each(FIELDS)('%s', (_field, put) => {
    for (const lone of LONES) expect(outcome(input(put(lone)))).toBe('unusable');
    expect(outcome(input(put(EMOJI)))).toMatchObject({ kind: 'verified' });
  });
});

// ─── ID-L-12: the copy ─────────────────────────────────────────────────────────

describe('ID-L-12: the admitted principal is a deep-frozen copy of the own data fields', () => {
  it('copies every field, drops unknown ones, and freezes every level', () => {
    const source = input({ extra: 'dropped', raw_token: 'secret' });
    const admitted = admitPrincipal(Object.freeze(source))!;
    expect(admitted).not.toBe(source);
    expect(admitted).toEqual({
      kind: 'verified',
      issuer: 'https://issuer.test.invalid',
      subject: 'alice',
      clientId: 'app',
      tenant: 'corp/acme',
      delegation: [{ subject: 'agent', issuer: 'https://agent.test.invalid' }],
      scopes: ['mcp', 'read'],
      quotaKey: '["bk"]',
      userKey: '["uk"]',
      tokenExpiresAt: 1_800_000_000,
      claims: { dept: 'finance', level: 3, admin: false },
    });
    expect(Object.keys(admitted)).not.toContain('extra');
    expect(Object.keys(admitted)).not.toContain('raw_token');
    expect(Object.isFrozen(admitted)).toBe(true);
    expect(Object.isFrozen(admitted.scopes)).toBe(true);
    expect(Object.isFrozen(admitted.delegation)).toBe(true);
    for (const hop of admitted.delegation) expect(Object.isFrozen(hop)).toBe(true);
    expect(Object.isFrozen(admitted.claims)).toBe(true);
    expect(Object.getPrototypeOf(admitted.claims)).toBeNull();
    expect(admitted.scopes).not.toBe(source.scopes);
    expect(admitted.delegation).not.toBe(source.delegation);
  });

  it('a hop keeps only subject and issuer; one without an issuer keeps it absent', () => {
    const admitted = admitPrincipal(Object.freeze(input({ delegation: [{ subject: 'a', act: { sub: 'x' } }, { subject: 'b', issuer: 'i' }] })))!;
    expect(admitted.delegation).toEqual([{ subject: 'a' }, { subject: 'b', issuer: 'i' }]);
    expect(Object.hasOwn(admitted.delegation[0]!, 'issuer')).toBe(false);
  });

  it('a minimal principal keeps its optional fields absent', () => {
    const admitted = admitPrincipal(
      Object.freeze({ kind: 'static', issuer: 'i', subject: 's', delegation: [], scopes: [], quotaKey: 'b', userKey: 'u' }),
    )!;
    expect(Object.keys(admitted).sort()).toEqual(['delegation', 'issuer', 'kind', 'quotaKey', 'scopes', 'subject', 'userKey']);
  });

  it('a shallow-frozen input whose scopes array changes after admission leaves the admitted copy unchanged', () => {
    const scopes = ['mcp', 'read'];
    const claims: Record<string, unknown> = { dept: 'finance' };
    const hop = { subject: 'agent' };
    const source = Object.freeze(input({ scopes, claims, delegation: [hop] }));
    const admitted = admitPrincipal(source)!;
    scopes.push('admin');
    scopes[0] = 'root';
    claims.dept = 'payroll';
    hop.subject = 'someone-else';
    expect(admitted.scopes).toEqual(['mcp', 'read']);
    expect(admitted.claims).toEqual({ dept: 'finance' });
    expect(admitted.delegation).toEqual([{ subject: 'agent' }]);
    // Admitting the changed input again makes a new copy of what it holds now.
    expect(admitPrincipal(source)!.scopes).toEqual(['root', 'read', 'admin']);
  });

  it('a getter is read once: a scopes getter that answers differently the second time is not asked again', () => {
    let reads = 0;
    const source = input();
    delete source.scopes;
    Object.defineProperty(source, 'scopes', {
      enumerable: true,
      get: () => {
        reads += 1;
        return reads === 1 ? ['mcp'] : Array.from({ length: 1_000 }, () => 'x');
      },
    });
    const admitted = admitPrincipal(Object.freeze(source))!;
    expect(reads).toBe(1);
    expect(admitted.scopes).toEqual(['mcp']);
  });

  it('a getter on a scope element or a claim is read once', () => {
    let scopeReads = 0;
    let claimReads = 0;
    const scopes: string[] = [];
    Object.defineProperty(scopes, 0, { enumerable: true, get: () => ((scopeReads += 1), scopeReads === 1 ? 'mcp' : 'x'.repeat(10_000)) });
    const claims = {};
    Object.defineProperty(claims, 'dept', { enumerable: true, get: () => ((claimReads += 1), claimReads === 1 ? 'finance' : 'x'.repeat(10_000)) });
    const admitted = admitPrincipal(Object.freeze(input({ scopes, claims })))!;
    expect([scopeReads, claimReads]).toEqual([1, 1]);
    expect(admitted.scopes).toEqual(['mcp']);
    expect(admitted.claims).toEqual({ dept: 'finance' });
  });
});

// ─── ID-L-13: the cache ────────────────────────────────────────────────────────

describe('ID-L-13: a principal MCPack made or admitted passes again without a copy', () => {
  it('the admitted copy is returned as it is, and is marked as admitted', () => {
    const source = Object.freeze(input());
    const admitted = admitPrincipal(source)!;
    expect(admitPrincipal(admitted)).toBe(admitted);
    expect(isAdmittedPrincipal(admitted)).toBe(true);
    // Only the copy is cached: the input is copied and checked each time it enters.
    expect(isAdmittedPrincipal(source)).toBe(false);
    expect(admitPrincipal(source)).not.toBe(admitted);
  });

  it('isAdmittedPrincipal is false for anything MCPack did not make or admit', () => {
    for (const value of [undefined, null, 'p', [], input(), Object.freeze(input())]) expect(isAdmittedPrincipal(value)).toBe(false);
  });

  it('a refused input is never cached', () => {
    const over = Object.freeze(input({ scopes: Array.from({ length: 129 }, (_, i) => `s${i}`) }));
    expect(admitPrincipal(over)).toBeUndefined();
    expect(isAdmittedPrincipal(over)).toBe(false);
  });
});

// ─── 20-RV-2 (m8): a principal that isn't frozen ───────────────────────────────

describe('20-RV-2 (m8): a principal that isn\'t frozen is copied, checked and deep-frozen like any other; nothing done to it later reaches the copy', () => {
  it('changing every level of an unfrozen input after admission leaves the admitted copy as it was', () => {
    const scopes = ['mcp', 'read'];
    const hop: Record<string, unknown> = { subject: 'agent', issuer: 'https://agent.test.invalid' };
    const claims: Record<string, unknown> = { dept: 'finance', level: 3, admin: false };
    const source = input({ scopes, delegation: [hop], claims });
    const admitted = admitPrincipal(source)!;
    source.kind = 'static';
    source.issuer = 'https://other.test.invalid';
    source.subject = 'mallory';
    source.quotaKey = '["other"]';
    source.scopes = ['admin'];
    scopes.push('write');
    (source.delegation as unknown[]).push({ subject: 'second' });
    hop.subject = 'someone-else';
    claims.dept = 'payroll';
    claims.admin = true;
    expect(admitted).toEqual(input());
    for (const level of [admitted, admitted.scopes, admitted.delegation, admitted.delegation[0], admitted.claims]) expect(Object.isFrozen(level)).toBe(true);
  });

  it('only the copy is cached: the input is checked again each time it enters, so a change made after admission is checked, never a stale answer', () => {
    const onOverLimit = vi.fn();
    const source = input();
    const first = admitPrincipal(source, onOverLimit)!;
    expect(isAdmittedPrincipal(source)).toBe(false);
    expect(admitPrincipal(first)).toBe(first);
    // Over a limit now: refused, with the over-limit callback, though the same object passed a moment ago.
    source.scopes = Array.from({ length: 129 }, (_, i) => `s${i}`);
    expect(admitPrincipal(source, onOverLimit)).toBeUndefined();
    expect(onOverLimit).toHaveBeenCalledTimes(1);
    // Malformed now: refused silently.
    source.scopes = ['mcp'];
    source.subject = '';
    expect(admitPrincipal(source, onOverLimit)).toBeUndefined();
    expect(onOverLimit).toHaveBeenCalledTimes(1);
    // Within the limits again: a new copy of what it holds now; the first copy is unchanged.
    source.subject = 'alice-2';
    const second = admitPrincipal(source, onOverLimit)!;
    expect(second).not.toBe(first);
    expect(second).toMatchObject({ subject: 'alice-2', scopes: ['mcp'] });
    expect(first).toEqual(input());
  });

  it('an unfrozen principal over any limit is still refused, never cut down, with the over-limit callback once', () => {
    for (const over of [
      { scopes: Array.from({ length: 129 }, (_, i) => `s${i}`) },
      { issuer: bytesOf(2049) },
      { quotaKey: bytesOf(2049) },
      { tenant: bytesOf(290) },
      { delegation: Array.from({ length: 9 }, (_, i) => ({ subject: `a${i}` })) },
      { claims: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`c${i}`, i])) },
    ]) {
      const onOverLimit = vi.fn();
      expect(admitPrincipal(input(over), onOverLimit)).toBeUndefined();
      expect(onOverLimit).toHaveBeenCalledTimes(1);
    }
  });

  it('a principal whose fields can\'t be read (a getter or a Proxy trap that throws) is refused as unusable, silently, frozen or not', () => {
    const throwing = (): Record<string, unknown> => {
      const source = input();
      delete source.scopes;
      Object.defineProperty(source, 'scopes', { enumerable: true, get: () => { throw new Error('getter failed'); } });
      return source;
    };
    const trap = (): object => new Proxy(input(), { get: () => { throw new Error('trap failed'); } });
    const onOverLimit = vi.fn();
    for (const value of [throwing(), Object.freeze(throwing()), trap(), Object.freeze(trap())]) {
      expect(() => admitPrincipal(value, onOverLimit)).not.toThrow();
      expect(admitPrincipal(value, onOverLimit)).toBeUndefined();
    }
    expect(onOverLimit).not.toHaveBeenCalled();
  });
});

// ─── 20-RV-5 (#4): unfrozen principals, and principals that can't be read ────

describe('20-RV-5 (#4): an unfrozen principal is admitted as its copy and over a limit calls onOverLimit; one that can\'t be read is refused, never thrown', () => {
  const UNREADABLE = unreadablePrincipals(input() as unknown as Principal);

  it('the review\'s case: a plain principal within every limit is admitted as a frozen copy; one over a limit is refused with onOverLimit once', () => {
    const plain = input();
    const admitted = admitPrincipal(plain);
    expect(admitted).toEqual(input());
    expect(admitted).not.toBe(plain);
    expect(Object.isFrozen(admitted)).toBe(true);
    const onOverLimit = vi.fn();
    expect(admitPrincipal(input({ scopes: Array.from({ length: PERSISTED_LIMITS.principalScopes + 1 }, (_, i) => `s${i}`) }), onOverLimit)).toBeUndefined();
    expect(onOverLimit).toHaveBeenCalledTimes(1);
  });

  it.each(UNREADABLE)('%s: admitPrincipal refuses it silently and isAdmittedPrincipal answers false, neither throwing', (_label, make) => {
    const onOverLimit = vi.fn();
    // Frozen too, where it can be: freezing a revoked Proxy, or one whose ownKeys trap throws, throws itself.
    let frozen: unknown[] = [];
    try {
      frozen = [Object.freeze(make())];
    } catch {
      // Only the unfrozen value, then.
    }
    for (const value of [make(), ...frozen]) {
      expect(() => admitPrincipal(value, onOverLimit)).not.toThrow();
      expect(admitPrincipal(value, onOverLimit)).toBeUndefined();
      expect(() => isAdmittedPrincipal(value)).not.toThrow();
      expect(isAdmittedPrincipal(value)).toBe(false);
      expect(isUsablePrincipal(value)).toBe(false);
    }
    expect(onOverLimit).not.toHaveBeenCalled();
  });
});

// ─── ID-L-14: the operator line for principals from outside ────────────────────

describe('ID-L-14: the operator line, once per process for each source', () => {
  it('prints each source\'s signed line once, whatever the number of refusals', async () => {
    // A fresh module, as a new process would load it: no line printed yet.
    vi.resetModules();
    const { warnOverLimitOnce } = await import('../src/identity/limits.js');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (let i = 0; i < 3; i += 1) {
      warnOverLimitOnce('the identity resolver');
      warnOverLimitOnce('a caller of handle.approvals');
      warnOverLimitOnce('a caller of createGate');
    }
    expect(warn.mock.calls.map((call) => call[0])).toEqual([
      "MCPack: the identity resolver gave a principal over MCPack's identity limits; it was refused.",
      "MCPack: a caller of handle.approvals gave a principal over MCPack's identity limits; it was refused.",
      "MCPack: a caller of createGate gave a principal over MCPack's identity limits; it was refused.",
    ]);
  });
});

// ─── ID-L-15: a custom identity.resolver (20-07a, Task 2) ──────────────────────

describe('ID-L-15: a custom identity.resolver\'s principal goes through the check; only the copy is used', () => {
  const OPAQUE: VerifiedToken = { token: 'opaque', clientId: '', scopes: [] };
  const RESOLVER_LINE = "MCPack: the identity resolver gave a principal over MCPack's identity limits; it was refused.";

  /** An identity runtime whose custom resolver answers `answer()`, behind a verifier that accepts any token. */
  function customRuntime(answer: () => unknown) {
    const verifier = {
      verifyAccessToken: async (token: string) => ({ token, clientId: '', scopes: [], expiresAt: Math.floor(Date.now() / 1000) + 300, resource: new URL(AUDIENCE_MCP) }),
    };
    const identity = snapshotIdentityConfig(
      { resolver: () => answer() as Principal, verifier, resources: { mcp: AUDIENCE_MCP, approver: AUDIENCE_APPROVER } },
      { mode: 'enforce' },
    );
    return createIdentityRuntime(identity, { mode: 'enforce' });
  }

  async function refusedByAuthenticate(pending: Promise<unknown>): Promise<void> {
    const error = await pending.then(() => undefined, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(OAuthError);
    expect(error).toMatchObject({ code: 'invalid_token', message: 'The access token is invalid.' });
  }

  it('a principal over a limit is refused at resolve and at authenticate, with the resolver\'s line printed once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const over = [
      Object.freeze(input({ scopes: Array.from({ length: 129 }, (_, i) => `s${i}`) })),
      Object.freeze(input({ issuer: 'i'.repeat(2049) })),
      Object.freeze(input({ claims: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`c${i}`, i])) })),
    ];
    for (const principal of over) {
      const runtime = customRuntime(() => principal);
      expect(await runtime.resolve({ transport: 'http', endpoint: 'mcp', token: OPAQUE })).toBeNull();
      expect(await runtime.resolve({ transport: 'http', endpoint: 'approver', token: OPAQUE })).toBeNull();
      await refusedByAuthenticate(runtime.authenticate('mcp', 'Bearer opaque'));
      await refusedByAuthenticate(runtime.authenticate('approver', 'Bearer opaque'));
    }
    expect(warn.mock.calls.map((call) => call[0])).toEqual([RESOLVER_LINE]);
  });

  it('a malformed principal is refused silently, as an unusable one is', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const principal of [input({ kind: 'admin' }), Object.freeze(input({ kind: 'admin' })), Object.freeze(input({ scopes: ['mcp', 7] }))]) {
      expect(await customRuntime(() => principal).resolve({ transport: 'http', endpoint: 'mcp', token: OPAQUE })).toBeNull();
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it('20-RV-2 (m8): a plain object literal within every limit, as a resolver may return, is resolved at both endpoints and authenticated as its checked copy; changing it afterwards changes nothing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const source = input();
    const runtime = customRuntime(() => source);
    const resolved = await runtime.resolve({ transport: 'http', endpoint: 'mcp', token: OPAQUE });
    expect(resolved).toEqual(input());
    expect(resolved).not.toBe(source);
    expect(isAdmittedPrincipal(resolved)).toBe(true);
    expect(await runtime.resolve({ transport: 'http', endpoint: 'approver', token: OPAQUE })).toEqual(input());
    // (This verifier issues tokens for the MCP endpoint only.)
    const authenticated = await runtime.authenticate('mcp', 'Bearer opaque');
    expect(authenticated).toEqual(input());
    (source.scopes as string[]).push('admin');
    source.subject = 'mallory';
    expect(resolved).toEqual(input());
    expect(authenticated).toEqual(input());
    expect(warn).not.toHaveBeenCalled();
  });

  it('20-RV-2 (m8): a plain object literal over a limit is refused at resolve and at authenticate, with the resolver\'s line', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const runtime = customRuntime(() => input({ scopes: Array.from({ length: 129 }, (_, i) => `s${i}`) }));
    expect(await runtime.resolve({ transport: 'http', endpoint: 'mcp', token: OPAQUE })).toBeNull();
    await refusedByAuthenticate(runtime.authenticate('approver', 'Bearer opaque'));
    // The line is printed once per process: an earlier test may have printed it.
    for (const call of warn.mock.calls) expect(call[0]).toBe(RESOLVER_LINE);
  });

  it.each(unreadablePrincipals(input() as unknown as Principal))(
    '20-RV-5 (#4): a resolver answer that can\'t be read (%s) is refused at resolve (null, never a rejection) and at authenticate, at both endpoints, silently',
    async (_label, make) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const runtime = customRuntime(make);
      for (const endpoint of ['mcp', 'approver'] as const) {
        expect(await runtime.resolve({ transport: 'http', endpoint, token: OPAQUE })).toBeNull();
      }
      await refusedByAuthenticate(runtime.authenticate('mcp', 'Bearer opaque'));
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it('an extra field is dropped: the principal handed on is the checked copy', async () => {
    const source = Object.freeze(input({ extra: 'dropped' }));
    const resolved = await customRuntime(() => source).authenticate('mcp', 'Bearer opaque');
    expect(resolved).not.toBe(source);
    expect(Object.hasOwn(resolved, 'extra')).toBe(false);
    const { extra: _extra, ...rest } = source as Record<string, unknown>;
    expect(resolved).toEqual(rest);
    expect(isAdmittedPrincipal(resolved)).toBe(true);
  });

  it('a mutable scopes array in a shallow-frozen principal can\'t change the principal used', async () => {
    const scopes = ['mcp'];
    const source = Object.freeze(input({ scopes }));
    const runtime = customRuntime(() => source);
    const resolved = await runtime.resolve({ transport: 'http', endpoint: 'mcp', token: OPAQUE });
    scopes.push('admin');
    expect(resolved!.scopes).toEqual(['mcp']);
    expect(Object.isFrozen(resolved!.scopes)).toBe(true);
    // The next request copies what the resolver hands over then.
    expect((await runtime.resolve({ transport: 'http', endpoint: 'mcp', token: OPAQUE }))!.scopes).toEqual(['mcp', 'admin']);
  });

  it('a principal MCPack already admitted is handed on as it is', async () => {
    const admitted = admitPrincipal(Object.freeze(input()))!;
    expect(await customRuntime(() => admitted).resolve({ transport: 'http', endpoint: 'mcp', token: OPAQUE })).toBe(admitted);
  });

  it('the static-transport checks use the copy: a static principal from the resolver serves stdio, never the approver endpoint', async () => {
    const source = Object.freeze(input({ kind: 'static', extra: 'dropped' }));
    const runtime = customRuntime(() => source);
    const resolved = await runtime.resolve({ transport: 'stdio', endpoint: 'mcp' });
    expect(resolved).toMatchObject({ kind: 'static', subject: 'alice' });
    expect(Object.hasOwn(resolved!, 'extra')).toBe(false);
    expect(await runtime.resolve({ transport: 'stdio', endpoint: 'approver' })).toBeNull();
    expect(await runtime.resolve({ transport: 'http', endpoint: 'mcp', token: OPAQUE })).toBeNull();
  });

  it('a kind getter that answers "verified" once and "static" later is read once: the copy is what the transport check sees', async () => {
    let reads = 0;
    const source = input();
    delete source.kind;
    Object.defineProperty(source, 'kind', { enumerable: true, get: () => ((reads += 1), reads === 1 ? 'verified' : 'static') });
    Object.freeze(source);
    const resolved = await customRuntime(() => source).resolve({ transport: 'http', endpoint: 'mcp', token: OPAQUE });
    expect(resolved?.kind).toBe('verified');
    expect(reads).toBe(1);
  });
});

// ─── ID-L-17: isUsablePrincipal means made or admitted by MCPack (20-07b) ──────

describe('ID-L-17: after entry, a usable principal is one MCPack made or admitted', () => {
  it('a well-formed frozen principal MCPack never checked is not usable; its admitted copy and a principal MCPack made are', () => {
    const raw = Object.freeze(input());
    expect(isUsablePrincipal(raw)).toBe(false);
    const admitted = admitPrincipal(raw)!;
    expect(isUsablePrincipal(admitted)).toBe(true);
    expect(isUsablePrincipal(createStaticPrincipal({ issuer: 'static', subject: 'dev', tenant: 'local', userKey: 'dev', role: 'agent' }))).toBe(true);
    // A copy of an admitted principal is a new object MCPack never checked.
    expect(isUsablePrincipal(Object.freeze({ ...admitted }))).toBe(false);
    for (const value of [undefined, null, 'alice', 42, Object.freeze({})]) expect(isUsablePrincipal(value)).toBe(false);
  });
});
