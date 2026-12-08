import { describe, it, expect } from 'vitest';
import { RESERVED_ARGUMENTS, canonicalise, parseStrict, stripMcpackMeta, stripReserved } from '../src/canonical.js';
import type { StrictSchema } from '../src/canonical.js';

const REFUND: StrictSchema = {
  type: 'object',
  properties: {
    payment_id: { type: 'string' },
    amount: { type: 'integer', minimum: 0 },
    ratio: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 1 },
    cap: { type: 'number', maximum: 10 },
    mode: { enum: ['full', 'partial'] },
    force: { type: 'boolean' },
    tags: { type: 'array', items: { type: 'string' } },
    meta: { type: 'object', properties: { note: { type: ['string', 'null'] } } },
    free: { type: 'object' },
  },
  required: ['payment_id'],
};

const ok = (raw: unknown) => parseStrict(REFUND, raw);

// ─── RS-5: type confusion ──────────────────────────────────────────────────────

describe('parseStrict', () => {
  it.each([
    ['a string number', { payment_id: 'p', amount: '100' }, 'wrong_type'],
    ['NaN', { payment_id: 'p', cap: Number.NaN }, 'not_finite'],
    ['Infinity', { payment_id: 'p', cap: Number.POSITIVE_INFINITY }, 'not_finite'],
    ['-1 where minimum is 0', { payment_id: 'p', amount: -1 }, 'out_of_range'],
    ['2^53', { payment_id: 'p', amount: 2 ** 53 }, 'unsafe_integer'],
    ['-(2^53) as a number', { payment_id: 'p', cap: -(2 ** 53) }, 'unsafe_integer'],
    ['a fraction for an integer', { payment_id: 'p', amount: 1.5 }, 'wrong_type'],
    ['an unknown key', { payment_id: 'p', extra: 1 }, 'unknown_key'],
    ['an inherited name as key', { payment_id: 'p', toString: 1 }, 'unknown_key'],
    ['a nested unknown key', { payment_id: 'p', meta: { other: 1 } }, 'unknown_key'],
    ['a constructor key', { payment_id: 'p', constructor: 1 }, 'forbidden_key'],
    ['a nested prototype key', { payment_id: 'p', free: { prototype: 1 } }, 'forbidden_key'],
    ['a missing required key', { amount: 1 }, 'missing_required'],
    ['a number for a string', { payment_id: 7 }, 'wrong_type'],
    ['"true" for a boolean', { payment_id: 'p', force: 'true' }, 'wrong_type'],
    ['a value outside the enum', { payment_id: 'p', mode: 'half' }, 'not_in_enum'],
    ['a ratio at the exclusive minimum', { payment_id: 'p', ratio: 0 }, 'out_of_range'],
    ['a ratio at the exclusive maximum', { payment_id: 'p', ratio: 1 }, 'out_of_range'],
    ['a cap above the maximum', { payment_id: 'p', cap: 11 }, 'out_of_range'],
    ['a number inside a string array', { payment_id: 'p', tags: ['a', 1] }, 'wrong_type'],
    ['undefined, which is not JSON', { payment_id: 'p', free: { x: undefined } }, 'wrong_type'],
    ['a bigint', { payment_id: 'p', free: { x: 1n } }, 'wrong_type'],
  ] as const)('RS-5: %s is refused', (_label, raw, reason) => {
    expect(ok(raw)).toEqual({ ok: false, reason });
  });

  it('RS-5: non-objects are refused', () => {
    for (const raw of [null, undefined, [], 'x', 1]) expect(ok(raw)).toEqual({ ok: false, reason: 'not_object' });
  });

  it('RS-5: nesting past 64 levels is refused', () => {
    let deep: unknown = 1;
    for (let i = 0; i < 70; i++) deep = { a: deep };
    expect(parseStrict({ type: 'object' }, deep)).toEqual({ ok: false, reason: 'too_deep' });
  });

  it('RS-5: valid arguments become null-prototype copies at every level', () => {
    const raw = { payment_id: 'p', amount: 0, ratio: 0.5, mode: 'full', force: false, tags: ['a'], meta: { note: null }, free: { any: { thing: [1] } } };
    const result = ok(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(Object.getPrototypeOf(result.args)).toBeNull();
    expect(Object.getPrototypeOf(result.args.meta)).toBeNull();
    expect(Object.getPrototypeOf((result.args.free as Record<string, unknown>).any)).toBeNull();
    expect(result.args).not.toBe(raw);
    expect(canonicalise(result.args)).toBe(canonicalise(raw));
    // A schema with no type accepts any JSON value; an integer passes as a number.
    expect(parseStrict({ properties: { v: {} } }, { v: 'x' }).ok).toBe(true);
    expect(parseStrict({ properties: { v: { type: 'number' } } }, { v: 3 }).ok).toBe(true);
  });

  it('does not swallow unexpected errors', () => {
    const raw = { payment_id: 'p' };
    Object.defineProperty(raw, 'payment_id', { enumerable: true, get: () => { throw new Error('boom'); } });
    expect(() => ok(raw)).toThrow('boom');
  });
});

// ─── RS-6: canonical form ──────────────────────────────────────────────────────

/** Small seeded PRNG (mulberry32) so the property test is reproducible. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomValue(next: () => number, depth: number): unknown {
  const pick = Math.floor(next() * (depth > 3 ? 5 : 7));
  switch (pick) {
    case 0: return null;
    case 1: return next() < 0.5;
    case 2: return Math.floor((next() - 0.5) * 1e6);
    case 3: return (next() - 0.5) * 1e3;
    case 4: return `s${Math.floor(next() * 1e4)}é"\\`;
    case 5: return Array.from({ length: Math.floor(next() * 4) }, () => randomValue(next, depth + 1));
    default: {
      const out: Record<string, unknown> = {};
      for (let i = Math.floor(next() * 5); i > 0; i--) out[`k${Math.floor(next() * 20)}`] = randomValue(next, depth + 1);
      return out;
    }
  }
}

/** The same value with every object's keys inserted in a shuffled order. */
function shuffleKeys(value: unknown, next: () => number): unknown {
  if (Array.isArray(value)) return value.map((item) => shuffleKeys(item, next));
  if (typeof value !== 'object' || value === null) return value;
  const entries = Object.entries(value);
  for (let i = entries.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [entries[i], entries[j]] = [entries[j]!, entries[i]!];
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of entries) out[key] = shuffleKeys(item, next);
  return out;
}

describe('canonicalise', () => {
  it('RS-6: sorted keys, no whitespace', () => {
    expect(canonicalise({ b: 1, a: [true, null, 'x'], c: { z: 1, y: 2 } })).toBe('{"a":[true,null,"x"],"b":1,"c":{"y":2,"z":1}}');
    expect(canonicalise(Object.assign(Object.create(null) as object, { b: 2, a: 1 }))).toBe('{"a":1,"b":2}');
  });

  it('RS-6: the canonical form is stable under key order and round-trips (property test, 500 cases)', () => {
    const next = rng(18_01);
    for (let i = 0; i < 500; i++) {
      const value = randomValue(next, 0);
      const form = canonicalise(value);
      expect(canonicalise(shuffleKeys(value, next))).toBe(form);
      expect(canonicalise(JSON.parse(form))).toBe(form);
      expect(form).not.toMatch(/[\n\t]|": |, "/);
    }
  });

  it('RS-6: non-JSON values are refused', () => {
    for (const bad of [undefined, Number.NaN, Number.POSITIVE_INFINITY, () => 1, Symbol('s')]) {
      expect(() => canonicalise(bad)).toThrow('MCPack: canonicalise accepts only JSON values.');
    }
  });
});

// ─── Stripping ─────────────────────────────────────────────────────────────────

describe('stripping', () => {
  it('CB-6 (strip): plan_handle and hold_id never pass; other keys do, and the input is unchanged', () => {
    expect(RESERVED_ARGUMENTS).toEqual(['plan_handle', 'hold_id']);
    const args = { plan_handle: 'pln_x', hold_id: 'hold_y', amount: 5, nested: { plan_handle: 'kept' } };
    const out = stripReserved(args);
    expect(Object.getPrototypeOf(out)).toBeNull();
    expect({ ...out }).toEqual({ amount: 5, nested: { plan_handle: 'kept' } });
    expect(args.plan_handle).toBe('pln_x');
  });

  it('RA-11 (strip): every caller _meta key under mcpack/ is removed', () => {
    const meta = { 'mcpack/idempotency-key': 'k', 'mcpack/execution-id': 'e', 'mcpack/anything': 1, progressToken: 7, 'other/mcpack/x': 2 };
    const out = stripMcpackMeta(meta);
    expect(Object.getPrototypeOf(out)).toBeNull();
    expect({ ...out }).toEqual({ progressToken: 7, 'other/mcpack/x': 2 });
    expect(stripMcpackMeta(undefined)).toBeUndefined();
  });
});

// ─── Review round 1 (R1-A) ─────────────────────────────────────────────────────

describe('parseStrict: review round 1 (R1-A)', () => {
  const SCHEMA: StrictSchema = {
    type: 'object',
    properties: {
      kind: { const: 'refund' },
      nothing: { const: null },
      shape: { const: { a: [1, 'x'] } },
      code: { type: 'string', pattern: '^[A-Z]{3}$' },
      loose: { type: 'string', pattern: 'b' },
      note: { type: 'string', maxLength: 3 },
      never: false,
      anything: true,
      none: { type: 'array', items: false },
      where: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      one: { oneOf: [{ type: 'integer' }, { type: 'string', maxLength: 2 }] },
      ambiguous: { oneOf: [{ type: 'number' }, { type: 'integer' }] },
      bounded: { type: 'integer', minimum: 0, maximum: 9 },
    },
  };
  const parse = (raw: unknown) => parseStrict(SCHEMA, raw);

  it('R1-A-12: const, pattern and maxLength are enforced; a false sub-schema refuses any value (D-18-40)', () => {
    const accepted: Record<string, unknown>[] = [
      { kind: 'refund' }, { nothing: null }, { shape: { a: [1, 'x'] } }, { code: 'ABC' }, { loose: 'abc' }, { note: 'héé' },
      { note: '\u{1F600}\u{1F600}\u{1F600}' }, { anything: { deep: [1] } }, { none: [] }, { bounded: 0 }, { bounded: 9 },
    ];
    for (const raw of accepted) expect([raw, parse(raw).ok]).toEqual([raw, true]);
    const refused: [Record<string, unknown>, string][] = [
      [{ kind: 'charge' }, 'not_const'], [{ nothing: 0 }, 'not_const'], [{ shape: { a: [1] } }, 'not_const'],
      [{ code: 'abc' }, 'pattern'], [{ code: 'ABCD' }, 'pattern'], [{ loose: 'a' }, 'pattern'],
      [{ note: 'four' }, 'too_long'], [{ note: '\u{1F600}'.repeat(4) }, 'too_long'],
      [{ never: 1 }, 'false_schema'], [{ never: null }, 'false_schema'], [{ none: [1] }, 'false_schema'],
      [{ bounded: -1 }, 'out_of_range'], [{ bounded: 10 }, 'out_of_range'],
    ];
    for (const [raw, reason] of refused) expect([raw, parse(raw)]).toEqual([raw, { ok: false, reason }]);
    // A pattern that only compiles without the u flag still applies; one that never compiles refuses every value.
    expect(parseStrict({ properties: { s: { type: 'string', pattern: '^a\\-b$' } } }, { s: 'a-b' }).ok).toBe(true);
    expect(parseStrict({ properties: { s: { type: 'string', pattern: '^a\\-b$' } } }, { s: 'ab' })).toEqual({ ok: false, reason: 'pattern' });
    expect(parseStrict({ properties: { s: { type: 'string', pattern: '(' } } }, { s: '(' })).toEqual({ ok: false, reason: 'pattern' });
    // pattern and maxLength apply to strings only.
    expect(parseStrict({ properties: { s: { pattern: '^x$', maxLength: 0 } } }, { s: 5 }).ok).toBe(true);
    // A const that is not JSON never matches.
    expect(parseStrict({ properties: { c: { const: Number.NaN } } }, { c: 1 })).toEqual({ ok: false, reason: 'not_const' });
    expect(parseStrict(false as unknown as StrictSchema, {})).toEqual({ ok: false, reason: 'false_schema' });
    expect(parseStrict(true as unknown as StrictSchema, { x: 1 }).ok).toBe(true);
  });

  it('R1-A-12: anyOf needs one branch to accept the value, oneOf exactly one (D-18-40)', () => {
    for (const where of ['', 'id=1', null]) expect(parse({ where }).ok).toBe(true);
    for (const where of [[], 0, {}, false]) expect(parse({ where })).toEqual({ ok: false, reason: 'wrong_type' });
    for (const one of [7, 'ab']) expect(parse({ one }).ok).toBe(true);
    for (const one of ['abc', 1.5, null]) expect(parse({ one })).toEqual({ ok: false, reason: 'wrong_type' });
    // 3 is both a number and an integer: two branches accept it, so oneOf refuses it.
    expect(parse({ ambiguous: 3 })).toEqual({ ok: false, reason: 'wrong_type' });
    expect(parse({ ambiguous: 3.5 }).ok).toBe(true);
    // The copy is still built from null-prototype objects.
    const objectOrNull: StrictSchema = { properties: { v: { anyOf: [{ type: 'object' }, { type: 'null' }] } } };
    const deep = parseStrict(objectOrNull, { v: { a: { b: 1 } } });
    expect(deep.ok && Object.getPrototypeOf(deep.args.v)).toBeNull();
    // An unexpected error inside a branch is not swallowed.
    const boom = {};
    Object.defineProperty(boom, 'x', { enumerable: true, get: () => { throw new Error('boom'); } });
    expect(() => parseStrict(objectOrNull, { v: boom })).toThrow('boom');
  });
});
