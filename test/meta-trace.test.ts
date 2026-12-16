/**
 * `traceparent` and `tracestate` (21A-21a; contracts draft §3.2 rules 6 and 7, MT-3): the validators alone.
 */
import { describe, expect, it } from 'vitest';
import { isValidTraceparent, isValidTracestate } from '../src/meta/trace.js';

const TRACE_ID = '0af7651916cd43dd8448eb211c80319c';
const PARENT_ID = 'b7ad6b7169203331';
const V00 = `00-${TRACE_ID}-${PARENT_ID}-01`;

describe('MT-3: traceparent (rule 6)', () => {
  it('accepts version 00, exactly 55 bytes', () => {
    expect(V00).toHaveLength(55);
    expect(isValidTraceparent(V00)).toBe(true);
    expect(isValidTraceparent(`00-${TRACE_ID}-${PARENT_ID}-00`)).toBe(true);
    expect(isValidTraceparent(`00-${TRACE_ID}-${PARENT_ID}-ff`)).toBe(true);
  });

  it('refuses version 00 at 54 and 56 bytes, or with a suffix', () => {
    expect(isValidTraceparent(V00.slice(0, 54))).toBe(false);
    expect(isValidTraceparent(`${V00}-`)).toBe(false);
    expect(isValidTraceparent(`${V00}-extra`)).toBe(false);
    expect(isValidTraceparent(`${V00}x`)).toBe(false);
    expect(isValidTraceparent(`${V00} `)).toBe(false);
  });

  it('accepts versions 01 to fe with nothing, or with a dash and a suffix, up to 512 bytes', () => {
    const v01 = `01-${TRACE_ID}-${PARENT_ID}-01`;
    expect(isValidTraceparent(v01)).toBe(true);
    expect(isValidTraceparent(`${v01}-what-the-future-adds`)).toBe(true);
    expect(isValidTraceparent(`fe-${TRACE_ID}-${PARENT_ID}-01`)).toBe(true);
    expect(isValidTraceparent(`${v01}-`)).toBe(true);
    expect(isValidTraceparent(`${v01}-${'a'.repeat(512 - 56)}`)).toBe(true);
    expect(isValidTraceparent(`${v01}-${'a'.repeat(512 - 56 + 1)}`)).toBe(false);
  });

  it('refuses a version 01 to fe value whose suffix does not start with a dash, or is not ASCII', () => {
    expect(isValidTraceparent(`01-${TRACE_ID}-${PARENT_ID}-01x`)).toBe(false);
    expect(isValidTraceparent(`01-${TRACE_ID}-${PARENT_ID}-01.more`)).toBe(false);
    expect(isValidTraceparent(`01-${TRACE_ID}-${PARENT_ID}-01-café`)).toBe(false);
  });

  it('refuses version ff, and a version that is not two lowercase hex digits', () => {
    expect(isValidTraceparent(`ff-${TRACE_ID}-${PARENT_ID}-01`)).toBe(false);
    expect(isValidTraceparent(`FE-${TRACE_ID}-${PARENT_ID}-01`)).toBe(false);
    expect(isValidTraceparent(`0g-${TRACE_ID}-${PARENT_ID}-01`)).toBe(false);
    expect(isValidTraceparent(`0-${TRACE_ID}-${PARENT_ID}-011`)).toBe(false);
  });

  it('refuses upper-case hex anywhere', () => {
    expect(isValidTraceparent(`00-${TRACE_ID.toUpperCase()}-${PARENT_ID}-01`)).toBe(false);
    expect(isValidTraceparent(`00-${TRACE_ID}-${PARENT_ID.toUpperCase()}-01`)).toBe(false);
    expect(isValidTraceparent(`00-${TRACE_ID}-${PARENT_ID}-0A`)).toBe(false);
    expect(isValidTraceparent(`00-${TRACE_ID.slice(0, 31)}C-${PARENT_ID}-01`)).toBe(false);
  });

  it('refuses an all-zero trace ID or parent ID, accepts one zero short of all', () => {
    expect(isValidTraceparent(`00-${'0'.repeat(32)}-${PARENT_ID}-01`)).toBe(false);
    expect(isValidTraceparent(`00-${TRACE_ID}-${'0'.repeat(16)}-01`)).toBe(false);
    expect(isValidTraceparent(`00-${'0'.repeat(31)}1-${PARENT_ID}-01`)).toBe(true);
    expect(isValidTraceparent(`00-${TRACE_ID}-${'0'.repeat(15)}1-01`)).toBe(true);
  });

  it('refuses a misplaced dash, wrong field lengths, and anything that is not a string', () => {
    expect(isValidTraceparent(`00_${TRACE_ID}-${PARENT_ID}-01`)).toBe(false);
    expect(isValidTraceparent(`00-${TRACE_ID}_${PARENT_ID}-01`)).toBe(false);
    expect(isValidTraceparent(`00-${TRACE_ID}-${PARENT_ID}_01`)).toBe(false);
    expect(isValidTraceparent(`00-${TRACE_ID.slice(1)}-${PARENT_ID}-01`)).toBe(false);
    expect(isValidTraceparent(`00-${TRACE_ID}0-${PARENT_ID.slice(1)}-01`)).toBe(false);
    expect(isValidTraceparent('')).toBe(false);
    for (const bad of [undefined, null, 5, true, {}, [V00], Buffer.from(V00)]) expect(isValidTraceparent(bad)).toBe(false);
  });
});

describe('MT-3: tracestate (rule 7)', () => {
  it('accepts the Trace Context examples', () => {
    for (const ok of ['congo=t61rcWkgMzE', 'rojo=00f067aa0ba902b7,congo=t61rcWkgMzE', 'vendor@tenant=value', 'a1_b*c/d-e=x y', '0tenant@sys=v']) {
      expect(isValidTracestate(ok), ok).toBe(true);
    }
  });

  it('allows spaces and tabs around commas', () => {
    expect(isValidTracestate('a=1 , b=2')).toBe(true);
    expect(isValidTracestate('a=1,\tb=2\t')).toBe(true);
    expect(isValidTracestate(' a=1 ,  b=2 ')).toBe(true);
  });

  it('accepts 32 members and refuses 33', () => {
    const members = (n: number) => Array.from({ length: n }, (_, i) => `k${i}=v`).join(',');
    expect(isValidTracestate(members(32))).toBe(true);
    expect(isValidTracestate(members(33))).toBe(false);
  });

  it('refuses a repeated key, including one written with different values', () => {
    expect(isValidTracestate('a=1,b=2,a=3')).toBe(false);
    expect(isValidTracestate('a=1,a=1')).toBe(false);
    expect(isValidTracestate('a@t=1,a@t=2')).toBe(false);
    expect(isValidTracestate('a@t=1,a@u=2')).toBe(true);
  });

  it('accepts 512 bytes and refuses 513', () => {
    // 15 members of "kNN=" + 31 characters = 35 bytes, plus 14 commas: well under; pad one value to land on the limit.
    const base = Array.from({ length: 8 }, (_, i) => `k${i}=${'v'.repeat(60)}`);
    const text = base.join(',');
    const pad = 512 - text.length;
    const at512 = `${text}${'x'.repeat(pad)}`;
    expect(at512).toHaveLength(512);
    expect(isValidTracestate(at512)).toBe(true);
    expect(isValidTracestate(`${at512}x`)).toBe(false);
  });

  it('refuses an empty string, an empty member, a member with no =, and a non-string', () => {
    expect(isValidTracestate('')).toBe(false);
    expect(isValidTracestate('a=1,')).toBe(false);
    expect(isValidTracestate(',a=1')).toBe(false);
    expect(isValidTracestate('a=1,,b=2')).toBe(false);
    expect(isValidTracestate('a')).toBe(false);
    expect(isValidTracestate('=1')).toBe(false);
    expect(isValidTracestate('a=')).toBe(false);
    for (const bad of [undefined, null, 1, {}, ['a=1']]) expect(isValidTracestate(bad)).toBe(false);
  });

  it('checks the key grammar', () => {
    for (const bad of ['A=1', '1a=1', '_a=1', 'a b=1', 'a.b=1', 'a@=1', '@t=1', 'a@T=1', 'a@1t=1', 'a@t@u=1', 'café=1', 'a$=1']) {
      expect(isValidTracestate(bad), bad).toBe(false);
    }
    expect(isValidTracestate(`${'a'.repeat(256)}=1`)).toBe(true);
    expect(isValidTracestate(`${'a'.repeat(257)}=1`)).toBe(false);
    expect(isValidTracestate(`${'1'.repeat(241)}@${'s'.repeat(14)}=1`)).toBe(true);
    expect(isValidTracestate(`${'1'.repeat(242)}@s=1`)).toBe(false);
    expect(isValidTracestate(`1@${'s'.repeat(15)}=1`)).toBe(false);
  });

  it('checks the value grammar: 1 to 256 printable ASCII, no comma or equals, no trailing space', () => {
    expect(isValidTracestate(`a=${'v'.repeat(256)}`)).toBe(true);
    expect(isValidTracestate(`a=${'v'.repeat(257)}`)).toBe(false);
    expect(isValidTracestate('a=b=c')).toBe(false);
    expect(isValidTracestate('a=b\u0001c')).toBe(false);
    expect(isValidTracestate('a=b\u007fc')).toBe(false);
    expect(isValidTracestate('a=café')).toBe(false);
    expect(isValidTracestate('a=b\tc')).toBe(false);
    expect(isValidTracestate('a=b c')).toBe(true);
  });

  it('judges a long value that fails at its last character', () => {
    const hostile = `${'a'.repeat(255)}=${'b'.repeat(249)}=`;
    expect(hostile.length).toBeLessThanOrEqual(512);
    expect(isValidTracestate(hostile)).toBe(false);
  });
});
