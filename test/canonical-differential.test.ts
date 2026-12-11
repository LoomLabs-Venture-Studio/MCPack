/**
 * The differential test of MCPack's two canonical-JSON functions (plan 20-03,
 * D-20-16, carry 8), written before they merged into one (Task 1) and kept to
 * check the merge (Task 2):
 *
 * - `canonicalise` (`src/canonical.ts`): call arguments, the rulebook's policy
 *   hash, the manifest hash and its tool pins, the configuration fingerprint,
 *   keyed argument digests, approval statements;
 * - `canonicalJson` (`src/journal/format.ts`): journal frames, both hash
 *   chains, snapshots, checkpoints.
 *
 * Both get the same inputs: 120,000 seeded random values (JSON values, and the
 * same with parts JSON can't hold: `undefined` members and elements, array
 * holes, class instances, functions, symbols, bigints, non-finite numbers and
 * lone surrogates), the number and string edges of RFC 8785, keys that sort
 * differently by UTF-16 code unit and by code point, `__proto__` and `toJSON`
 * keys, nesting near and past the 64-level limit, and the fixtures of
 * `test/canonical.test.ts` and `test/journal-format.test.ts`. Each input is
 * one of three classes: both accept it (and then the bytes must be
 * identical), both refuse it, or they disagree.
 *
 * Finding at 1d5a611: no input that both accept gets different bytes, so no
 * stored hash, policy hash, manifest hash or keyed digest depends on which of
 * the two computed it. They disagree in exactly the ways {@link DISAGREEMENTS}
 * lists, which is the record of what the merge changed:
 *
 * 1. an array hole: `canonicalise` skips it and writes text that isn't JSON
 *    (`[1,,2]`); `canonicalJson` refuses it;
 * 2. an object that isn't plain data (a class instance, a `Date`, a `Map`, a
 *    boxed primitive, a typed array, an object with another prototype):
 *    `canonicalise` writes its own enumerable properties (never `toJSON`);
 *    `canonicalJson` refuses it;
 * 3. an object member whose value is `undefined`: `canonicalise` refuses it;
 *    `canonicalJson` leaves the member out, as `JSON.stringify` does, before
 *    it reads the member's name, so it also passes a lone surrogate there.
 *
 * Counts at 1d5a611 (seed 20_0301, 120,000 inputs): both accept 109,850 with
 * 0 byte differences; both refuse 5,837; only `canonicalise` accepts 3,398
 * (a hole in 1,451, a non-plain object in 2,068; 905 of its texts aren't
 * JSON); only `canonicalJson` accepts 915 (all an undefined member; 23 of them
 * have one under a name with a lone surrogate, and in 22 that name is what
 * `canonicalise` refused). Each test prints its own counts.
 *
 * The merge (Task 2): one function, `canonicalise`, refusing holes and
 * non-plain objects; `undefined` members are refused by default and left out
 * with `{ undefinedMembers: 'omit' }`, which the journal passes (its
 * `canonicalJson` is that, under its old name until 20-14). The two functions
 * are copied here as they were at 1d5a611 (checked against the live ones
 * before the merge), and the merged function is checked against the copies on
 * every input:
 *
 * - by default it writes exactly what `canonicalise` wrote, for every input
 *   `canonicalise` accepted, except one with a hole or a non-plain object,
 *   which it refuses;
 * - with undefined members left out it writes exactly what `canonicalJson`
 *   wrote, for every input `canonicalJson` accepted, except one whose omitted
 *   member has a name with a lone surrogate, which it refuses (it reads the
 *   name first, as `canonicalise` did);
 * - so every input both accepted keeps its bytes, in both modes, and the
 *   pinned digest of the seeded corpus is unchanged; whatever either refused
 *   for a hole or a non-plain object, it refuses in both modes; it never
 *   accepts what both refused.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicalise, type CanonicalOptions } from '../src/canonical.js';
import { canonicalJson } from '../src/journal/format.js';
import { POLICY_HASH, SETTING, T0 } from './support/journal-builder.js';

// ─── The two functions at 1d5a611, copied verbatim ─────────────────────────────

/** A lone UTF-16 surrogate (both files declare the same pattern). */
const LONE_SURROGATE_AT_1D5A611 = /\p{Cs}/u;

const isRecordAt1d5a611 = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function canonicalStringAt1d5a611(value: string): string {
  if (LONE_SURROGATE_AT_1D5A611.test(value)) {
    throw new TypeError('MCPack: canonicalise refuses a string with a lone (unpaired) UTF-16 surrogate.');
  }
  return JSON.stringify(value);
}

/** `canonicalise`, `src/canonical.ts:258-306` at 1d5a611. */
function canonicaliseAt1d5a611(args: unknown): string {
  if (typeof args === 'string') return canonicalStringAt1d5a611(args);
  if (Array.isArray(args)) return `[${args.map(canonicaliseAt1d5a611).join(',')}]`;
  if (isRecordAt1d5a611(args)) {
    const keys = Object.keys(args).sort();
    return `{${keys.map((key) => `${canonicalStringAt1d5a611(key)}:${canonicaliseAt1d5a611(args[key])}`).join(',')}}`;
  }
  const text = JSON.stringify(args) as string | undefined;
  if (text === undefined || (typeof args === 'number' && !Number.isFinite(args))) {
    throw new TypeError('MCPack: canonicalise accepts only JSON values.');
  }
  return text;
}

function refuseCanonicalAt1d5a611(what: string): never {
  throw new TypeError(`MCPack: canonical JSON (RFC 8785) refuses ${what}.`);
}

function journalStringAt1d5a611(value: string): string {
  if (LONE_SURROGATE_AT_1D5A611.test(value)) refuseCanonicalAt1d5a611('a string with a lone surrogate');
  return JSON.stringify(value);
}

function journalValueAt1d5a611(value: unknown): string {
  switch (typeof value) {
    case 'string':
      return journalStringAt1d5a611(value);
    case 'number':
      if (!Number.isFinite(value)) refuseCanonicalAt1d5a611('a non-finite number');
      return JSON.stringify(value);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'object': {
      if (value === null) return 'null';
      if (Array.isArray(value)) {
        const parts: string[] = [];
        for (let i = 0; i < value.length; i += 1) parts.push(journalValueAt1d5a611(value[i]));
        return `[${parts.join(',')}]`;
      }
      const proto: unknown = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) refuseCanonicalAt1d5a611('an object that is not plain JSON data');
      const record = value as Record<string, unknown>;
      const parts: string[] = [];
      for (const key of Object.keys(record).sort()) {
        const member = record[key];
        if (member === undefined) continue;
        parts.push(`${journalStringAt1d5a611(key)}:${journalValueAt1d5a611(member)}`);
      }
      return `{${parts.join(',')}}`;
    }
    default:
      return refuseCanonicalAt1d5a611(`a value of type ${typeof value}`);
  }
}

/** The journal's `canonicalJson`, `src/journal/format.ts:225-289` at 1d5a611. */
function canonicalJsonAt1d5a611(value: unknown): string {
  return journalValueAt1d5a611(value);
}

// ─── Running and checking ──────────────────────────────────────────────────────

type Outcome = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly message: string };

function run(serialise: (value: unknown) => string, value: unknown): Outcome {
  try {
    return { ok: true, text: serialise(value) };
  } catch (error: unknown) {
    return { ok: false, message: (error as Error).message };
  }
}

const OMIT: CanonicalOptions = { undefinedMembers: 'omit' };

const isJson = (text: string): boolean => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

/** The merged function as the journal calls it. */
const omitting = (value: unknown): string => canonicalise(value, OMIT);

/** Every refusal of the merged function: one fixed text per reason, carrying none of the input. */
const REFUSAL =
  /^MCPack: canonical JSON \(RFC 8785\) refuses (a string with a lone \(unpaired\) UTF-16 surrogate|a non-finite number|an array with a hole|an object that is not plain JSON data|an object member whose value is undefined|a value of type (undefined|function|symbol|bigint))\.$/;

/**
 * Why the two disagreed on a value: what a walk over all of it finds.
 * `lone_key_undefined`: an undefined member whose name has a lone surrogate
 * (canonicalJson left the member out before it read the name).
 */
type Cause = 'hole' | 'not_plain' | 'undefined_member' | 'lone_key_undefined';

/** Every cause of disagreement anywhere in `value` (into non-plain objects too, as `canonicalise` walked them). */
function causesOf(value: unknown, found: Set<Cause> = new Set(), seen: Set<object> = new Set()): Set<Cause> {
  if (typeof value !== 'object' || value === null || seen.has(value)) return found;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (!(i in value)) found.add('hole');
      else causesOf(value[i], found, seen);
    }
    return found;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) found.add('not_plain');
  for (const key of Object.keys(value)) {
    const member = (value as Record<string, unknown>)[key];
    if (member === undefined) {
      found.add('undefined_member');
      if (LONE_SURROGATE_AT_1D5A611.test(key)) found.add('lone_key_undefined');
    } else {
      causesOf(member, found, seen);
    }
  }
  return found;
}

/** How inputs were treated at 1d5a611, and what the merged function changes, counted. */
interface Tally {
  cases: number;
  /** Both accepted at 1d5a611: the merged function writes the same bytes in both modes. */
  bothAccepted: number;
  /** Of those, bytes that differ in either mode: must stay 0. */
  differentBytes: number;
  bothRefused: number;
  onlyCanonicaliseAccepted: number;
  onlyCanonicalJsonAccepted: number;
  /** canonicalise accepted at 1d5a611; the merged function refuses (in both modes): a hole, a non-plain object. */
  nowRefusedHole: number;
  nowRefusedNotPlain: number;
  /** canonicalJson accepted at 1d5a611; the merged function refuses with undefined members omitted: a lone surrogate in an omitted member's name. */
  nowRefusedLoneName: number;
}

const newTally = (): Tally => ({
  cases: 0,
  bothAccepted: 0,
  differentBytes: 0,
  bothRefused: 0,
  onlyCanonicaliseAccepted: 0,
  onlyCanonicalJsonAccepted: 0,
  nowRefusedHole: 0,
  nowRefusedNotPlain: 0,
  nowRefusedLoneName: 0,
});

/** One line for the test output. */
const summary = (name: string, t: Tally): string =>
  `${name}: ${t.cases} inputs. At 1d5a611: both accepted ${t.bothAccepted}, both refused ${t.bothRefused}, ` +
  `only canonicalise accepted ${t.onlyCanonicaliseAccepted}, only canonicalJson accepted ${t.onlyCanonicalJsonAccepted}. ` +
  `Merged: different bytes on inputs both accepted ${t.differentBytes}; newly refused: hole ${t.nowRefusedHole}, ` +
  `non-plain object ${t.nowRefusedNotPlain}, omitted member named with a lone surrogate ${t.nowRefusedLoneName}`;

/**
 * Check the merged function on `value` against the two functions at 1d5a611,
 * and count. `expect` runs only on a mismatch: this runs on 140,000 inputs.
 */
function check(value: unknown, tally: Tally): void {
  const oldA = run(canonicaliseAt1d5a611, value);
  const oldB = run(canonicalJsonAt1d5a611, value);
  const merged = run(canonicalise, value);
  const omitted = run(omitting, value);
  const journal = run(canonicalJson, value);
  tally.cases += 1;
  // The journal's canonicalJson is the merged function with undefined members omitted.
  if (journal.ok !== omitted.ok || (journal.ok && omitted.ok && journal.text !== omitted.text)) expect(journal).toEqual(omitted);
  for (const outcome of [merged, omitted]) {
    if (!outcome.ok && !REFUSAL.test(outcome.message)) expect(outcome.message).toMatch(REFUSAL);
  }
  const causes = causesOf(value);
  const hole = causes.has('hole');
  const notPlain = causes.has('not_plain');
  // By default: what canonicalise wrote, less holes and non-plain objects. Omitting: what canonicalJson wrote,
  // less an omitted member named with a lone surrogate.
  const wantMerged = oldA.ok && !hole && !notPlain ? oldA.text : null;
  const wantOmitted = oldB.ok && !causes.has('lone_key_undefined') ? oldB.text : null;
  const gotMerged = merged.ok ? merged.text : null;
  const gotOmitted = omitted.ok ? omitted.text : null;
  if (gotMerged !== wantMerged || gotOmitted !== wantOmitted) {
    expect({ merged: gotMerged, omitted: gotOmitted }).toEqual({ merged: wantMerged, omitted: wantOmitted });
  }
  // Whatever either refused for a hole or a non-plain object, the merged function refuses in both modes.
  if ((hole || notPlain) && (merged.ok || omitted.ok)) expect({ merged, omitted }).toEqual({ merged: { ok: false }, omitted: { ok: false } });
  if (oldA.ok && oldB.ok) {
    tally.bothAccepted += 1;
    if (gotMerged !== oldA.text || gotOmitted !== oldB.text || oldA.text !== oldB.text) tally.differentBytes += 1;
    // Real JSON, and a fixed point: what a reader parses back canonicalises to the same text.
    const parsed: unknown = JSON.parse(oldA.text);
    if (canonicalise(parsed) !== oldA.text) expect(canonicalise(parsed)).toBe(oldA.text);
  } else if (!oldA.ok && !oldB.ok) {
    tally.bothRefused += 1;
    // Never looser: what both refused, the merged function refuses in both modes.
    if (merged.ok || omitted.ok) expect({ merged, omitted }).toEqual({ merged: { ok: false }, omitted: { ok: false } });
  } else if (oldA.ok) {
    tally.onlyCanonicaliseAccepted += 1;
  } else {
    tally.onlyCanonicalJsonAccepted += 1;
  }
  if (oldA.ok && !merged.ok) {
    if (hole) tally.nowRefusedHole += 1;
    if (notPlain) tally.nowRefusedNotPlain += 1;
  }
  if (oldB.ok && !omitted.ok) tally.nowRefusedLoneName += 1;
}

// ─── The seeded generator ──────────────────────────────────────────────────────

/** Small seeded PRNG (mulberry32), as `test/canonical.test.ts` uses for its RS-6 property test. */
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

interface Gen {
  readonly next: () => number;
  /** How often a part JSON can't hold is put in (0: never). */
  readonly dirt: number;
}

const pick = <T>(g: Gen, list: readonly T[]): T => list[Math.floor(g.next() * list.length)]!;
const chance = (g: Gen, p: number): boolean => g.next() < p;

const EMOJI = '\ud83d\ude00';

/**
 * String and key pieces: the escapes JSON must write, separators, non-ASCII,
 * the code points around the surrogates, pairs, and names with a meaning in
 * JavaScript. `'\uffff'`, `'\ue000'` and `'\ufb33'` sort after a pair by code
 * point but before it by code unit.
 */
const PIECES: readonly string[] = [
  '', 'a', 'A', 'b', 'Z', 'aa', 'ab', '0', '1', '10', '2', ' ', 'k1', '__proto__', 'constructor', 'prototype', 'toJSON',
  'valueOf', 'hasOwnProperty', 'length', '"', '\\', '/', '\b', '\f', '\n', '\r', '\t', '\u0000', '\u0001', '\u001f',
  '\u007f', '\u0080', '\u00e9', '\u00f6', '\u00ff', '\u0100', '\u20ac', '\u2028', '\u2029', '\u200b', '\u200e', '\u202e',
  '\ufeff', '\ud7ff', '\ue000', '\ufb33', '\ufffd', '\uffff', '\u65e5\u672c', EMOJI, '\ud800\udc00', '\udbff\udfff',
];

/** Strings with one unpaired surrogate (only in dirty cases). */
const LONE: readonly string[] = ['\ud800', '\udbff', '\udc00', '\udfff', `${EMOJI.slice(0, 1)}x`, `x${EMOJI.slice(1)}`];

/** Numbers whose ECMAScript serialisation has a form of its own (RFC 8785 Appendix B, and neighbours). */
const NUMBERS: readonly number[] = [
  0, -0, 1, -1, 0.1, 0.5, 1 / 3, 4.35, 0.30000000000000004, 1e21, 1e20, 999999999999999900000, 1e-6, 1e-7, 1e-27, 1e30,
  123456789012345680000, 5e-324, -5e-324, 2 ** -1074, Number.MIN_VALUE, Number.MAX_VALUE, -Number.MAX_VALUE, 1e300,
  Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1, Number.MAX_SAFE_INTEGER - 1, Number.MIN_SAFE_INTEGER,
  Number.MIN_SAFE_INTEGER - 1, 2 ** 53, -(2 ** 53), 9.999999999999997e22, 1e23, 1.0000000000000001e23, 333333333.3333333,
  -0.0000033333333333333333, 1424953923781206.2, Number.EPSILON,
];

const NON_FINITE: readonly number[] = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];

class Point {
  constructor(
    readonly x: unknown,
    readonly y: unknown,
  ) {}
}

class Money {
  constructor(readonly cents: number) {}
  toJSON(): string {
    return `${this.cents / 100}`;
  }
}

/** An array subclass: an array to both functions. */
class List<T> extends Array<T> {}

function genString(g: Gen): string {
  let out = '';
  for (let n = Math.floor(g.next() * 5); n > 0; n -= 1) out += chance(g, g.dirt * 0.15) ? pick(g, LONE) : pick(g, PIECES);
  return out;
}

function genNumber(g: Gen): number {
  if (chance(g, g.dirt * 0.1)) return pick(g, NON_FINITE);
  const p = g.next();
  if (p < 0.4) return pick(g, NUMBERS);
  if (p < 0.7) return Math.floor((g.next() - 0.5) * 2 ** Math.floor(g.next() * 54));
  return (g.next() - 0.5) * 10 ** Math.floor(g.next() * 60 - 30);
}

/** Leaves that aren't JSON. */
const DIRTY_LEAVES: readonly (() => unknown)[] = [
  () => undefined,
  () => () => 1,
  () => Symbol('s'),
  () => 10n,
  () => Number.NaN,
];

/** Objects that aren't plain data; the generator may fill some with values. */
const NON_PLAIN: readonly ((g: Gen, depth: number) => unknown)[] = [
  () => new Date(0),
  () => new Map([['a', 1]]),
  () => new Set([1]),
  () => /x/g,
  () => Object(`ab`) as unknown,
  () => Object(7) as unknown,
  () => Object(false) as unknown,
  () => new Uint8Array([1, 2]),
  () => Buffer.from('hi'),
  () => new Error('e'),
  (g, depth) => new Point(genValue(g, depth + 1), genValue(g, depth + 1)),
  () => new Money(250),
  (g, depth) => Object.assign(Object.create({ inherited: 1 }) as object, { own: genValue(g, depth + 1) }),
  (g, depth) => Object.assign(Object.create(Object.create(null) as object) as object, { own: genValue(g, depth + 1) }),
];

function genKey(g: Gen): string {
  return chance(g, 0.5) ? pick(g, PIECES) : genString(g);
}

function genArray(g: Gen, depth: number): unknown[] {
  const out: unknown[] = chance(g, 0.05) ? new List<unknown>() : [];
  for (let n = Math.floor(g.next() * 5); n > 0; n -= 1) out.push(genValue(g, depth + 1));
  if (chance(g, g.dirt * 0.6)) {
    // A hole: in the middle (delete), or at the end (a longer length).
    if (out.length > 0 && chance(g, 0.6)) delete out[Math.floor(g.next() * out.length)];
    else out.length += 1;
  }
  return out;
}

function genObject(g: Gen, depth: number): Record<string, unknown> {
  const out = (chance(g, 0.3) ? Object.create(null) : {}) as Record<string, unknown>;
  for (let n = Math.floor(g.next() * 6); n > 0; n -= 1) {
    const value = chance(g, g.dirt * 0.2) ? undefined : genValue(g, depth + 1);
    // defineProperty, so `__proto__` is an own key like any other.
    Object.defineProperty(out, genKey(g), { value, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

function genValue(g: Gen, depth: number): unknown {
  if (chance(g, g.dirt * 0.08)) return pick(g, DIRTY_LEAVES)();
  if (depth < 6 && chance(g, g.dirt * 0.1)) return pick(g, NON_PLAIN)(g, depth);
  switch (Math.floor(g.next() * (depth > 4 ? 5 : 7))) {
    case 0:
      return null;
    case 1:
      return chance(g, 0.5);
    case 2:
      return genNumber(g);
    case 3:
    case 4:
      return genString(g);
    case 5:
      return genArray(g, depth);
    default:
      return genObject(g, depth);
  }
}

/** The dirt levels the cases cycle through: one case in four is clean JSON. */
const DIRT: readonly number[] = [0, 0.03, 0.1, 0.3];

/** A value nested `depth` levels deep, alternating arrays and objects, with `leaf` at the bottom. */
function nested(depth: number, leaf: unknown): unknown {
  let value = leaf;
  for (let d = 0; d < depth; d += 1) value = d % 2 === 0 ? [value] : { [`k${d % 3}`]: value, z: d };
  return value;
}

// ─── Hand-written cases ────────────────────────────────────────────────────────

/**
 * Every way the two disagreed at 1d5a611, with what each one wrote and what
 * the merged function writes (`null`: refused). The record of what the merge
 * changed: the stricter refusal wins.
 */
interface Disagreement {
  readonly label: string;
  readonly make: () => unknown;
  /** What each wrote at 1d5a611. */
  readonly canonicalise: string | null;
  readonly canonicalJson: string | null;
  /** What the merged function writes: by default, and with undefined members omitted (the journal). */
  readonly merged: string | null;
  readonly omitted: string | null;
}

/** An array with a hole in the middle. */
function holed(): unknown[] {
  const out = [1, 2, 3];
  delete out[1];
  return out;
}

/** An array with a hole at the end. */
function trailingHole(): unknown[] {
  const out: unknown[] = [1];
  out.length = 2;
  return out;
}

const DISAGREEMENTS: readonly Disagreement[] = [
  // 1. Holes: canonicalise skipped them and wrote text that isn't JSON. Refused now.
  { label: 'an array hole', make: holed, canonicalise: '[1,,3]', canonicalJson: null, merged: null, omitted: null },
  { label: 'a hole at the end of an array', make: trailingHole, canonicalise: '[1,]', canonicalJson: null, merged: null, omitted: null },
  { label: 'a hole deep inside', make: () => ({ a: [{ b: holed() }] }), canonicalise: '{"a":[{"b":[1,,3]}]}', canonicalJson: null, merged: null, omitted: null },
  { label: 'an empty array of length 2', make: () => new Array(2), canonicalise: '[,]', canonicalJson: null, merged: null, omitted: null },
  // 2. Objects that aren't plain data: canonicalise wrote their own enumerable properties, never toJSON.
  // Refused now.
  { label: 'a Date', make: () => new Date(0), canonicalise: '{}', canonicalJson: null, merged: null, omitted: null },
  { label: 'a Map', make: () => new Map([['a', 1]]), canonicalise: '{}', canonicalJson: null, merged: null, omitted: null },
  { label: 'a Set', make: () => new Set([1]), canonicalise: '{}', canonicalJson: null, merged: null, omitted: null },
  { label: 'a RegExp', make: () => /x/g, canonicalise: '{}', canonicalJson: null, merged: null, omitted: null },
  { label: 'an Error', make: () => new Error('e'), canonicalise: '{}', canonicalJson: null, merged: null, omitted: null },
  { label: 'a boxed string', make: () => Object('ab') as unknown, canonicalise: '{"0":"a","1":"b"}', canonicalJson: null, merged: null, omitted: null },
  { label: 'a boxed number', make: () => Object(7) as unknown, canonicalise: '{}', canonicalJson: null, merged: null, omitted: null },
  { label: 'a Uint8Array', make: () => new Uint8Array([1, 2]), canonicalise: '{"0":1,"1":2}', canonicalJson: null, merged: null, omitted: null },
  { label: 'a Buffer', make: () => Buffer.from('hi'), canonicalise: '{"0":104,"1":105}', canonicalJson: null, merged: null, omitted: null },
  { label: 'a class instance', make: () => new Point(1, 'b'), canonicalise: '{"x":1,"y":"b"}', canonicalJson: null, merged: null, omitted: null },
  { label: 'a class instance with toJSON (not called)', make: () => new Money(250), canonicalise: '{"cents":250}', canonicalJson: null, merged: null, omitted: null },
  {
    label: 'an object whose prototype is another plain object',
    make: () => Object.assign(Object.create({ inherited: 1 }) as object, { own: 2 }),
    canonicalise: '{"own":2}',
    canonicalJson: null,
    merged: null,
    omitted: null,
  },
  {
    label: 'an object whose prototype has a null prototype',
    make: () => Object.assign(Object.create(Object.create(null) as object) as object, { own: 2 }),
    canonicalise: '{"own":2}',
    canonicalJson: null,
    merged: null,
    omitted: null,
  },
  { label: 'a class instance deep inside', make: () => ({ at: [new Date(0)] }), canonicalise: '{"at":[{}]}', canonicalJson: null, merged: null, omitted: null },
  // 3. undefined members: canonicalise refused them; canonicalJson left them out. The merged function
  // refuses them by default and leaves them out for the journal.
  { label: 'an undefined member', make: () => ({ a: undefined, b: 1 }), canonicalise: null, canonicalJson: '{"b":1}', merged: null, omitted: '{"b":1}' },
  { label: 'only undefined members', make: () => ({ a: undefined }), canonicalise: null, canonicalJson: '{}', merged: null, omitted: '{}' },
  { label: 'an undefined member deep inside', make: () => ({ a: [{ b: undefined, c: [] }] }), canonicalise: null, canonicalJson: '{"a":[{"c":[]}]}', merged: null, omitted: '{"a":[{"c":[]}]}' },
  {
    label: 'an undefined member of a null-prototype object',
    make: () => Object.assign(Object.create(null) as object, { x: undefined, y: null }),
    canonicalise: null,
    canonicalJson: '{"y":null}',
    merged: null,
    omitted: '{"y":null}',
  },
  // canonicalJson left an undefined member out before it read the name, so a lone surrogate there passed;
  // the merged function reads the name first, as canonicalise did.
  { label: 'an undefined member under a name with a lone surrogate', make: () => ({ ['k\ud800']: undefined }), canonicalise: null, canonicalJson: '{}', merged: null, omitted: null },
];

/** Inputs on the edges that both treat alike: `[label, value, text]` (`null`: both refuse). */
const AGREEMENTS: readonly (readonly [string, () => unknown, string | null])[] = [
  ['undefined', () => undefined, null],
  ['an undefined element', () => [1, undefined], null],
  ['a function', () => () => 1, null],
  ['a function member (an own toJSON)', () => ({ toJSON: () => 'x' }), null],
  ['a symbol', () => Symbol('s'), null],
  ['a symbol member', () => ({ s: Symbol('s') }), null],
  ['a bigint', () => 10n, null],
  ['NaN', () => Number.NaN, null],
  ['Infinity', () => Number.POSITIVE_INFINITY, null],
  ['-Infinity inside', () => ({ a: [Number.NEGATIVE_INFINITY] }), null],
  ['a lone surrogate', () => '\ud800', null],
  ['a lone surrogate in a key', () => ({ ['k\udc00']: 1 }), null],
  ['a lone surrogate inside a class instance', () => new Point('\ud800', 1), null],
  ['an undefined member of a class instance', () => new Point(undefined, 1), null],
  ['a hole beside an undefined member', () => ({ a: holed(), b: undefined }), null],
  ['-0', () => -0, '0'],
  ['1e21', () => 1e21, '1e+21'],
  ['1e-7', () => 1e-7, '1e-7'],
  ['5e-324', () => 5e-324, '5e-324'],
  ['MAX_SAFE_INTEGER + 1', () => Number.MAX_SAFE_INTEGER + 1, '9007199254740992'],
  ['MAX_SAFE_INTEGER - 1', () => Number.MAX_SAFE_INTEGER - 1, '9007199254740990'],
  ['a null-prototype object', () => Object.assign(Object.create(null) as object, { b: 1, a: 2 }), '{"a":2,"b":1}'],
  ['an own __proto__ key', () => JSON.parse('{"__proto__":{"a":1},"b":2}') as unknown, '{"__proto__":{"a":1},"b":2}'],
  ['an own toJSON key that is data', () => ({ toJSON: 1 }), '{"toJSON":1}'],
  ['a frozen object', () => Object.freeze({ b: [1], a: 'x' }), '{"a":"x","b":[1]}'],
  ['an array subclass', () => List.from([1, 2]), '[1,2]'],
  ['an arguments object (its prototype is Object.prototype)', () => (function (..._: unknown[]) { return arguments; })(1, 2), '{"0":1,"1":2}'],
  ['an array with extra properties', () => Object.assign([1], { extra: 2 }), '[1]'],
  ['a symbol-keyed member (ignored)', () => ({ [Symbol('s')]: 1, a: 1 }), '{"a":1}'],
  ['a non-enumerable member (ignored)', () => Object.defineProperty({ a: 1 }, 'hidden', { value: undefined, enumerable: false }), '{"a":1}'],
  ['escapes', () => '"\\/\b\f\n\r\t\u0000\u001f\u007f\u2028\u2029', '"\\"\\\\/\\b\\f\\n\\r\\t\\u0000\\u001f\u007f\u2028\u2029"'],
  ['a pair', () => EMOJI, `"${EMOJI}"`],
  // Code-unit order: a pair (D83D) sorts before U+E000, U+FB33 and U+FFFF, though its code point is higher.
  [
    'keys in code-unit order, not code-point order',
    () => ({ '\uffff': 1, '\ufb33': 2, '\ue000': 3, [EMOJI]: 4, '\ud7ff': 5 }),
    `{"\ud7ff":5,"${EMOJI}":4,"\ue000":3,"\ufb33":2,"\uffff":1}`,
  ],
];

/** RFC 8785 §3.2.2's sample input, as `test/journal-format.test.ts` (JR-5) gives it, on one line. */
const RFC_8785_SAMPLE = String.raw`{"numbers":[333333333.33333329,1E30,4.50,2e-3,0.000000000000000000000000001],"string":"\u20ac$\u000F\u000aA'\u0042\u0022\u005c\\\"\/","literals":[null,true,false]}`;

/** RFC 8785 §3.2.3's property names, as JR-5 gives them. */
const RFC_8785_SORT_SAMPLE = String.raw`{"\u20ac":"Euro Sign","\r":"Carriage Return","\ufb33":"Hebrew Letter Dalet With Dagesh","1":"One","\ud83d\ude00":"Emoji: Grinning Face","\u0080":"Control","\u00f6":"Latin Small Letter O With Diaeresis"}`;

// ─── The tests ─────────────────────────────────────────────────────────────────

describe('one canonicaliser: the merged function against the two at 1d5a611 (D-20-16)', () => {
  it('every disagreement at 1d5a611 is as recorded, and the merged function does what the record says', () => {
    for (const d of DISAGREEMENTS) {
      const got = {
        label: d.label,
        canonicalise: run(canonicaliseAt1d5a611, d.make()),
        canonicalJson: run(canonicalJsonAt1d5a611, d.make()),
        merged: run(canonicalise, d.make()),
        omitted: run(omitting, d.make()),
        journal: run(canonicalJson, d.make()),
      };
      const text = (o: Outcome): string | null => (o.ok ? o.text : null);
      expect({
        label: d.label,
        canonicalise: text(got.canonicalise),
        canonicalJson: text(got.canonicalJson),
        merged: text(got.merged),
        omitted: text(got.omitted),
        journal: text(got.journal),
      }).toEqual({ label: d.label, canonicalise: d.canonicalise, canonicalJson: d.canonicalJson, merged: d.merged, omitted: d.omitted, journal: d.omitted });
      for (const o of [got.merged, got.omitted]) if (!o.ok) expect(o.message).toMatch(REFUSAL);
    }
    // canonicalise's text for a hole at 1d5a611 wasn't JSON at all.
    expect(isJson(canonicaliseAt1d5a611(holed()))).toBe(false);
    // The merged function never reads toJSON: a class instance with one is refused, not converted.
    expect(() => canonicalise(new Money(250))).toThrow('MCPack: canonical JSON (RFC 8785) refuses an object that is not plain JSON data.');
  });

  it('the edges both treated alike keep their outcome and bytes, in both modes', () => {
    for (const [label, make, text] of AGREEMENTS) {
      const a = run(canonicaliseAt1d5a611, make());
      const b = run(canonicalJsonAt1d5a611, make());
      const merged = run(canonicalise, make());
      const omitted = run(omitting, make());
      const t = (o: Outcome): string | null => (o.ok ? o.text : null);
      expect({ label, a: t(a), b: t(b), merged: t(merged), omitted: t(omitted) }).toEqual({ label, a: text, b: text, merged: text, omitted: text });
    }
  });

  it('120,000 seeded inputs: every input both accepted keeps its bytes; only holes, non-plain objects and lone-surrogate names of omitted members are newly refused', { timeout: 300_000 }, () => {
    const tally = newTally();
    const next = rng(20_0301);
    for (let i = 0; i < 120_000; i += 1) {
      const g: Gen = { next, dirt: DIRT[i % DIRT.length]! };
      check(genValue(g, 0), tally);
    }
    console.info(summary('seeded', tally));
    expect(tally.cases).toBe(120_000);
    expect(tally.differentBytes).toBe(0);
    // The same corpus as before the merge (Task 1's counts at 1d5a611).
    expect({
      bothAccepted: tally.bothAccepted,
      bothRefused: tally.bothRefused,
      onlyCanonicaliseAccepted: tally.onlyCanonicaliseAccepted,
      onlyCanonicalJsonAccepted: tally.onlyCanonicalJsonAccepted,
    }).toEqual({ bothAccepted: 109_850, bothRefused: 5_837, onlyCanonicaliseAccepted: 3_398, onlyCanonicalJsonAccepted: 915 });
    // Everything only canonicalise accepted had a hole or a non-plain object: all refused now.
    expect(tally.nowRefusedHole).toBe(1_451);
    expect(tally.nowRefusedNotPlain).toBe(2_068);
    // Of what only canonicalJson accepted, only the inputs with an undefined member named with a lone surrogate are
    // refused now: 23. (Task 1 counted 22: those where canonicalise refused for that name, not for another undefined
    // member it reached first.)
    expect(tally.nowRefusedLoneName).toBe(23);
  });

  it('nesting near and past the 64-level limit: the same, at every depth', () => {
    const tally = newTally();
    for (const depth of [1, 2, 31, 32, 63, 64, 65, 66, 100, 128, 512, 1_000]) {
      for (const leaf of ['x', EMOJI, 0, null, [], {}, '\ud800', Number.NaN, undefined, holed(), new Date(0), { a: undefined }]) {
        check(nested(depth, leaf), tally);
      }
    }
    console.info(summary('nested', tally));
    expect(tally.differentBytes).toBe(0);
    expect(tally.bothAccepted).toBe(12 * 6);
    expect(tally.bothRefused).toBe(12 * 3);
    expect(tally.nowRefusedHole + tally.nowRefusedNotPlain).toBe(12 * 2);
    expect(tally.onlyCanonicalJsonAccepted).toBe(12);
    expect(tally.nowRefusedLoneName).toBe(0);
  });

  it('the fixtures of test/canonical.test.ts (RS-6) and test/journal-format.test.ts (JR-3, JR-5)', () => {
    const tally = newTally();
    // RS-6: sorted keys and no whitespace; a null-prototype object; non-JSON values.
    check({ b: 1, a: [true, null, 'x'], c: { z: 1, y: 2 } }, tally);
    expect(canonicalise({ b: 1, a: [true, null, 'x'], c: { z: 1, y: 2 } })).toBe('{"a":[true,null,"x"],"b":1,"c":{"y":2,"z":1}}');
    check(Object.assign(Object.create(null) as object, { b: 2, a: 1 }), tally);
    for (const bad of [undefined, Number.NaN, Number.POSITIVE_INFINITY, () => 1, Symbol('s')]) check(bad, tally);
    // RS-6's property corpus (seed 18_01, 500 values).
    const next = rng(18_01);
    const randomValue = (depth: number): unknown => {
      const p = Math.floor(next() * (depth > 3 ? 5 : 7));
      switch (p) {
        case 0: return null;
        case 1: return next() < 0.5;
        case 2: return Math.floor((next() - 0.5) * 1e6);
        case 3: return (next() - 0.5) * 1e3;
        case 4: return `s${Math.floor(next() * 1e4)}é"\\`;
        case 5: return Array.from({ length: Math.floor(next() * 4) }, () => randomValue(depth + 1));
        default: {
          const out: Record<string, unknown> = {};
          for (let i = Math.floor(next() * 5); i > 0; i--) out[`k${Math.floor(next() * 20)}`] = randomValue(depth + 1);
          return out;
        }
      }
    };
    for (let i = 0; i < 500; i += 1) check(randomValue(0), tally);
    // JR-5: RFC 8785 §3.2.2's sample, §3.2.3's sort, Appendix B's numbers, §3.2.2.2's surrogates, non-JSON data.
    check(JSON.parse(RFC_8785_SAMPLE), tally);
    for (const serialise of [canonicalise, canonicalJson]) {
      expect(serialise(JSON.parse(RFC_8785_SAMPLE))).toBe(
        String.raw`{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\u000f\nA'B\"\\\\\"/"}`,
      );
    }
    check(JSON.parse(RFC_8785_SORT_SAMPLE), tally);
    check({ ab: 1, a: 2, '': 3, aa: 4 }, tally);
    for (const ieee of [
      '0000000000000000', '8000000000000000', '0000000000000001', '8000000000000001', '7fefffffffffffff', 'ffefffffffffffff',
      '4340000000000000', 'c340000000000000', '4430000000000000', '7fffffffffffffff', '7ff0000000000000', '44b52d02c7e14af5',
      '44b52d02c7e14af6', '44b52d02c7e14af7', '444b1ae4d6e2ef4e', '444b1ae4d6e2ef4f', '444b1ae4d6e2ef50', '3eb0c6f7a0b5ed8c',
      '3eb0c6f7a0b5ed8d', '41b3de4355555553', '41b3de4355555554', '41b3de4355555555', '41b3de4355555556', '41b3de4355555557',
      'becbf647612f3696', '43143ff3c1cb0959',
    ]) {
      check(Buffer.from(ieee, 'hex').readDoubleBE(0), tally);
    }
    for (const value of ['\udead', { ['a\ud800']: 1 }, ['\udc00x'], EMOJI]) check(value, tally);
    for (const value of [undefined, () => 1, Symbol('s'), 1n, new Date(0), new Map(), holed(), [undefined]]) check(value, tally);
    for (const value of [{ a: undefined, b: 1 }, Object.assign(Object.create(null) as object, { z: true, y: false }), JSON.parse('{"__proto__":{"a":1}}'), -0]) {
      check(value, tally);
    }
    // JR-3's pinned record bodies (state, evidence, event): exactly the pinned text, in both modes.
    const bodies: readonly (readonly [unknown, string])[] = [
      [
        { v: 0, ts: T0, phase: 'checkpoint', decisionId: 'cp_first', policyHash: POLICY_HASH, reason: 'first', nextHash: SETTING },
        `{"decisionId":"cp_first","nextHash":{"alg":"sha384","contentKeyId":"c1","principalKeyId":"p1"},"phase":"checkpoint","policyHash":"${POLICY_HASH}","reason":"first","ts":1765270000000,"v":0}`,
      ],
      [
        { v: 0, kind: 'state', key: `usage/hmac-sha384:c1:${'7e'.repeat(48)}`, value: { window: '2026-12-09', used: 4000 } },
        `{"key":"usage/hmac-sha384:c1:${'7e'.repeat(48)}","kind":"state","v":0,"value":{"used":4000,"window":"2026-12-09"}}`,
      ],
      [
        {
          v: 0, ts: T0 + 1000, phase: 'authorized', decisionId: 'dec_v3', policyHash: POLICY_HASH,
          principalKey: `hmac-sha384:p1:${'c3'.repeat(48)}`, role: 'support-agent', tool: 'refund_payment',
          argHash: `hmac-sha384:c1:${'a1'.repeat(48)}`, outcome: 'allow', rulesFired: [], planId: null, holdId: null,
          facts: { memo: { truncated: true, hash: `hmac-sha384:c1:${'b2'.repeat(48)}`, bytes: 2048 }, amount: 4200 },
          upstream: 'payments',
        },
        `{"argHash":"hmac-sha384:c1:${'a1'.repeat(48)}","decisionId":"dec_v3","facts":{"amount":4200,"memo":{"bytes":2048,"hash":"hmac-sha384:c1:${'b2'.repeat(48)}","truncated":true}},"holdId":null,"outcome":"allow","phase":"authorized","planId":null,"policyHash":"${POLICY_HASH}","principalKey":"hmac-sha384:p1:${'c3'.repeat(48)}","role":"support-agent","rulesFired":[],"tool":"refund_payment","ts":1765270001000,"upstream":"payments","v":0}`,
      ],
      [
        { v: 0, kind: 'event', event: { v: 0, eventId: 'evt_v4', type: 'hold.created', holdId: 'hold_v4', kind: 'call', status: 'pending', approverRole: 'finance-lead', seq: 4, at: T0 + 2000 } },
        `{"event":{"approverRole":"finance-lead","at":1765270002000,"eventId":"evt_v4","holdId":"hold_v4","kind":"call","seq":4,"status":"pending","type":"hold.created","v":0},"kind":"event","v":0}`,
      ],
    ];
    for (const [body, text] of bodies) {
      check(body, tally);
      expect(canonicalise(body)).toBe(text);
      expect(canonicalJson(body)).toBe(text);
    }
    console.info(summary('fixtures', tally));
    expect(tally.differentBytes).toBe(0);
    // Date, Map and the hole of JR-5's non-JSON list are refused now; its undefined member is left out by the journal only.
    expect(tally.nowRefusedHole + tally.nowRefusedNotPlain).toBe(3);
    expect(tally.onlyCanonicalJsonAccepted).toBe(1);
  });

  it('the pinned digest of the seeded corpus is unchanged: every input both accepted, with the merged function\'s bytes', { timeout: 300_000 }, () => {
    // sha256 over each text and a newline, in order: any byte change to an input both accepted moves it.
    const hash = createHash('sha256');
    let accepted = 0;
    const next = rng(20_0302);
    for (let i = 0; i < 20_000; i += 1) {
      const value = genValue({ next, dirt: DIRT[i % DIRT.length]! }, 0);
      if (!run(canonicaliseAt1d5a611, value).ok || !run(canonicalJsonAt1d5a611, value).ok) continue;
      const text = canonicalise(value);
      expect(canonicalJson(value)).toBe(text);
      hash.update(text, 'utf8').update('\n');
      accepted += 1;
    }
    expect({ accepted, digest: hash.digest('hex') }).toEqual({ accepted: CORPUS_ACCEPTED, digest: CORPUS_DIGEST });
  });
});

/**
 * How many of the 20,000 inputs of seed 20_0302 both functions accept at
 * 1d5a611, and the sha256 of their canonical texts. A change to the
 * generator above moves both; a change to the canonical bytes moves the digest.
 */
const CORPUS_ACCEPTED = 18_339;
const CORPUS_DIGEST = '98b9f540f2e39b15983010b6886f05b7b0dd0369784b7d19dfde8c789c528a73';
