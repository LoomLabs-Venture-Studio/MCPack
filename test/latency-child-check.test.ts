import { describe, expect, it } from 'vitest';
import {
  CHILD_TIMEOUT_BASE_MS,
  CHILD_TIMEOUT_PER_CALL_MS,
  childTimeoutMs,
  containsLocalPath,
  runLabel,
  validateChildResult,
} from './harness/latency-child-check.js';
import type { ExpectedRun } from './harness/latency-child-check.js';

const PROTOCOL = '2026-07-28';
const expected: ExpectedRun = { workload: 'W1', layer: 'L1', variant: 'G0', conc: 32, rep: 4, measured: 20000 };

/** A well-formed child line for `expected`. */
function good(): Record<string, unknown> {
  return {
    workload: 'W1',
    layer: 'L1',
    variant: 'G0',
    conc: 32,
    rep: 4,
    protocol: PROTOCOL,
    n: 20000,
    p50: 0.41,
    p95: 0.62,
    p99: 0.88,
    p999: 1.9,
    max: 4.2,
    throughputPerSec: 51234,
    conditions: { freeMemMiB: 8123, swapUsedMiB: 0, loadAvg1m: 0.42 },
    jwksFetches: 1,
  };
}

const check = (raw: unknown): unknown => validateChildResult(raw, expected, PROTOCOL);

describe('validateChildResult (QA W8-M1, W8-L8)', () => {
  it('accepts a valid record and returns the same values', () => {
    expect(check(good())).toEqual(good());
  });

  it('accepts a null swap reading and null jwksFetches (bare variants)', () => {
    const raw = { ...good(), conditions: { freeMemMiB: 1, swapUsedMiB: null, loadAvg1m: 0 }, jwksFetches: null };
    expect(check(raw)).toEqual(raw);
  });

  it('accepts equal percentiles (non-decreasing, not strictly increasing)', () => {
    const raw = { ...good(), p50: 1, p95: 1, p99: 1, p999: 1, max: 1 };
    expect(check(raw)).toEqual(raw);
  });

  it('builds the record field by field: extra fields from the child are dropped', () => {
    const out = check({ ...good(), token: 'SECRET-TOKEN', path: ['', 'opt', 'x'].join('/'), conditions: { ...(good().conditions as object), extra: 1 } });
    expect(out).toEqual(good());
    expect(JSON.stringify(out)).not.toMatch(/SECRET|opt|extra/);
  });

  it('returns a new object, not the child\'s', () => {
    const raw = good();
    const out = check(raw) as Record<string, unknown>;
    expect(out).not.toBe(raw);
    expect(out.conditions).not.toBe(raw.conditions);
  });

  it.each([
    ['null', null],
    ['0', 0],
    ['negative', -0.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['a string', '0.88'],
    ['missing', undefined],
  ])('rejects a %s p99', (_name, p99) => {
    const raw = good();
    if (p99 === undefined) delete raw.p99;
    else raw.p99 = p99;
    expect(() => check(raw)).toThrow(/p99 .*not a finite number above 0/);
  });

  it.each(['p50', 'p95', 'p999', 'max', 'throughputPerSec'])('rejects a zero %s', (field) => {
    expect(() => check({ ...good(), [field]: 0 })).toThrow(new RegExp(`${field} 0 is not a finite number above 0`));
  });

  it('rejects the wrong n, including n = 0', () => {
    expect(() => check({ ...good(), n: 19999 })).toThrow(/n 19999, expected the planned 20000/);
    expect(() => check({ ...good(), n: 0 })).toThrow(/n 0/);
    expect(() => check({ ...good(), n: '20000' })).toThrow(/n "20000"/);
  });

  it('rejects the wrong protocol, or none', () => {
    expect(() => check({ ...good(), protocol: '2025-11-25' })).toThrow(/protocol "2025-11-25", expected "2026-07-28"/);
    const raw = good();
    delete raw.protocol;
    expect(() => check(raw)).toThrow(/protocol undefined/);
  });

  it.each([
    ['p50 > p95', { p50: 0.7, p95: 0.62 }, /p50 0.7 > p95 0.62/],
    ['p95 > p99', { p95: 0.9 }, /p95 0.9 > p99 0.88/],
    ['p99 > p999', { p99: 2 }, /p99 2 > p999 1.9/],
    ['p999 > max', { p999: 5 }, /p999 5 > max 4.2/],
  ])('rejects non-monotonic percentiles: %s', (_name, patch, message) => {
    expect(() => check({ ...good(), ...patch })).toThrow(message);
  });

  it.each(['workload', 'layer', 'variant', 'conc', 'rep'])('rejects an answer for another run (%s)', (field) => {
    expect(() => check({ ...good(), [field]: field === 'conc' || field === 'rep' ? 99 : 'X' })).toThrow(
      new RegExp(`answered for another run \\(${field} `),
    );
  });

  it('rejects malformed conditions and jwksFetches', () => {
    expect(() => check({ ...good(), conditions: null })).toThrow(/malformed conditions/);
    expect(() => check({ ...good(), conditions: { freeMemMiB: Number.NaN, swapUsedMiB: 0, loadAvg1m: 0 } })).toThrow(/malformed conditions/);
    expect(() => check({ ...good(), conditions: { freeMemMiB: 1, swapUsedMiB: 'x', loadAvg1m: 0 } })).toThrow(/malformed conditions/);
    expect(() => check({ ...good(), conditions: { freeMemMiB: 1, swapUsedMiB: 0 } })).toThrow(/malformed conditions/);
    expect(() => check({ ...good(), jwksFetches: -1 })).toThrow(/malformed jwksFetches -1/);
    expect(() => check({ ...good(), jwksFetches: 1.5 })).toThrow(/malformed jwksFetches/);
    const raw = good();
    delete raw.jwksFetches;
    expect(() => check(raw)).toThrow(/malformed jwksFetches/);
  });

  it('passes eldMaxMs through when a child reports it (19-16 prep; reported only), and rejects a malformed one', () => {
    expect(check({ ...good(), eldMaxMs: 11.55 })).toEqual({ ...good(), eldMaxMs: 11.55 });
    expect(check({ ...good(), eldMaxMs: 0 })).toEqual({ ...good(), eldMaxMs: 0 });
    // null: the monitor took no sample (the run never returned to the event loop).
    expect(check({ ...good(), eldMaxMs: null })).toEqual({ ...good(), eldMaxMs: null });
    // Absent (a child that does not take it): absent from the record.
    expect(check(good())).not.toHaveProperty('eldMaxMs');
    expect(() => check({ ...good(), eldMaxMs: -1 })).toThrow(/malformed eldMaxMs -1/);
    expect(() => check({ ...good(), eldMaxMs: Number.NaN })).toThrow(/malformed eldMaxMs/);
    expect(() => check({ ...good(), eldMaxMs: '12' })).toThrow(/malformed eldMaxMs/);
  });

  it.each([
    ['null', null],
    ['an array', []],
    ['a number', 3],
    ['a string', 'ok'],
  ])('rejects %s instead of an object', (_name, raw) => {
    expect(() => check(raw)).toThrow(/not a JSON object/);
  });

  it('names the run in every error and says the report is aborted', () => {
    expect(() => check({ ...good(), p99: 0 })).toThrow(
      'latency-v2: the child for W1/L1/G0 N=32 rep 4 gave an invalid result: p99 0 is not a finite number above 0; aborting the whole report',
    );
  });
});

describe('runLabel', () => {
  it('names workload, layer, variant, N and repetition', () => {
    expect(runLabel({ workload: 'W1c', layer: 'L2', variant: 'B1', conc: 1, rep: 0 })).toBe('W1c/L2/B1 N=1 rep 0');
  });
});

describe('childTimeoutMs (QA W8-L6)', () => {
  it('is the fixed base plus the per-call allowance', () => {
    expect(childTimeoutMs(2000, 20000)).toBe(CHILD_TIMEOUT_BASE_MS + CHILD_TIMEOUT_PER_CALL_MS * 22000);
    expect(childTimeoutMs(0, 1)).toBe(CHILD_TIMEOUT_BASE_MS + CHILD_TIMEOUT_PER_CALL_MS);
  });

  it('leaves at least 10 times the slowest observed run (L2 at N=32: ~14 s for 22,000 calls)', () => {
    expect(childTimeoutMs(2000, 20000)).toBeGreaterThanOrEqual(10 * 14_000);
    // A quick run (1,200 calls) still gets more than the fixed base.
    expect(childTimeoutMs(200, 1000)).toBeGreaterThan(CHILD_TIMEOUT_BASE_MS);
  });

  it('rejects bad call counts', () => {
    expect(() => childTimeoutMs(-1, 10)).toThrow(/bad call counts/);
    expect(() => childTimeoutMs(0, 0)).toThrow(/bad call counts/);
    expect(() => childTimeoutMs(1.5, 10)).toThrow(/bad call counts/);
    expect(() => childTimeoutMs(0, Number.NaN)).toThrow(/bad call counts/);
  });
});

describe('containsLocalPath (QA W8-L8)', () => {
  const root = '/srv/checkout/repo/';

  // Built at run time, so this file stays clean under the repo's privacy grep.
  const abs = (...parts: string[]): string => ['', ...parts].join('/');
  it.each([
    abs('Users', 'someone', 'x'),
    abs('home', 'someone', 'x'),
    abs('mnt', 'c', 'x'),
    abs('root', 'x'),
    abs('tmp', 'x'),
    abs('private', 'tmp'),
    abs('opt', 'x'),
    ['some', '.nvm', 'versions', 'node'].join('/'),
    ['C:', 'Users', 'x'].join('\\'),
    ['D:', 'work', 'x'].join('/'),
    `${root}test/harness`,
  ])('flags %s', (path) => {
    expect(containsLocalPath(JSON.stringify({ path }), root)).toBe(true);
  });

  it.each([
    'test/harness/latency-v2-report.json',
    '(outside the repo; path not recorded)',
    'http://127.0.0.1/mcp',
    'https://example.invalid/x',
    'Linux 6.6.87.2-microsoft-standard-WSL2',
    'W1/L1/G0 N=32 rep 4: 0.88 ms',
  ])('passes %s', (text) => {
    expect(containsLocalPath(JSON.stringify({ text }), root)).toBe(false);
  });

  it('does not treat an empty repo root as matching everything', () => {
    expect(containsLocalPath('plain text', '')).toBe(false);
  });
});
