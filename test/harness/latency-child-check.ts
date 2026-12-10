/**
 * Checks for the latency orchestrator (`latency-v2.ts`), kept pure and
 * separate so they can be unit-tested without spawning a run (QA W8-M1,
 * W8-L6, W8-L8). Nothing here changes how latency is measured: these only
 * refuse bad data, bound a hung child and keep paths out of the report.
 *
 * - `validateChildResult`: a child's one JSON line, checked against the run
 *   the orchestrator asked for, and rebuilt field by field. Any problem
 *   throws, naming the run, so no report is written.
 * - `childTimeoutMs`: the kill timeout for one child, from its call counts.
 * - `containsLocalPath`: whether report text holds an absolute local path.
 *
 * @since v2.0 (Phase 17, plan 17-15)
 */

import type { ChildResult, RunConditions, RunKey } from './latency-variants.js';

/** What the orchestrator asked one child for: the run key and the measured count. */
export interface ExpectedRun extends RunKey {
  readonly measured: number;
}

/** A short name for one run, used in every error about it. */
export function runLabel(key: RunKey): string {
  return `${key.workload}/${key.layer}/${key.variant} N=${key.conc} rep ${key.rep}`;
}

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isFiniteNumber = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/** The latency fields, in the order they must not decrease. */
const PERCENTILES = ['p50', 'p95', 'p99', 'p999', 'max'] as const;

/**
 * Validates one child's parsed output against the run that was asked for and
 * returns a fresh record built field by field (unknown fields are dropped).
 * Throws on: a non-object; another run's key; a protocol other than
 * `protocol`; `n` other than the planned measured count; any of p50, p95,
 * p99, p999, max or throughputPerSec not a finite number above 0;
 * percentiles that decrease (p50 ≤ p95 ≤ p99 ≤ p999 ≤ max must hold); or
 * malformed conditions or jwksFetches.
 */
export function validateChildResult(raw: unknown, expected: ExpectedRun, protocol: string): ChildResult {
  const label = runLabel(expected);
  const fail = (why: string): never => {
    throw new Error(`latency-v2: the child for ${label} gave an invalid result: ${why}; aborting the whole report`);
  };
  if (!isRecord(raw)) return fail('not a JSON object');

  for (const field of ['workload', 'layer', 'variant', 'conc', 'rep'] as const) {
    if (raw[field] !== expected[field]) {
      fail(`answered for another run (${field} ${JSON.stringify(raw[field])}, expected ${JSON.stringify(expected[field])})`);
    }
  }
  if (raw.protocol !== protocol) fail(`protocol ${JSON.stringify(raw.protocol)}, expected ${JSON.stringify(protocol)}`);
  if (raw.n !== expected.measured) fail(`n ${JSON.stringify(raw.n)}, expected the planned ${expected.measured} measured calls`);

  for (const field of [...PERCENTILES, 'throughputPerSec'] as const) {
    const value = raw[field];
    if (!isFiniteNumber(value) || value <= 0) fail(`${field} ${JSON.stringify(value) ?? String(value)} is not a finite number above 0`);
  }
  for (let i = 1; i < PERCENTILES.length; i++) {
    const lo = PERCENTILES[i - 1]!;
    const hi = PERCENTILES[i]!;
    if ((raw[lo] as number) > (raw[hi] as number)) {
      fail(`percentiles decrease (${lo} ${String(raw[lo])} > ${hi} ${String(raw[hi])})`);
    }
  }

  const c = raw.conditions;
  if (
    !isRecord(c) ||
    !isFiniteNumber(c.freeMemMiB) ||
    !(c.swapUsedMiB === null || isFiniteNumber(c.swapUsedMiB)) ||
    !isFiniteNumber(c.loadAvg1m)
  ) {
    fail('malformed conditions');
  }
  const conditions = c as unknown as RunConditions;
  const jwks = raw.jwksFetches;
  if (!(jwks === null || (Number.isInteger(jwks) && (jwks as number) >= 0))) fail(`malformed jwksFetches ${JSON.stringify(jwks)}`);
  // 19-16 prep: the event-loop delay maximum, reported only; null without a sample; absent from children that do not take it.
  const eld = raw.eldMaxMs;
  if (eld !== undefined && eld !== null && !(isFiniteNumber(eld) && eld >= 0)) fail(`malformed eldMaxMs ${JSON.stringify(eld) ?? String(eld)}`);

  return {
    workload: expected.workload,
    layer: expected.layer,
    variant: expected.variant,
    conc: expected.conc,
    rep: expected.rep,
    protocol,
    n: expected.measured,
    p50: raw.p50 as number,
    p95: raw.p95 as number,
    p99: raw.p99 as number,
    p999: raw.p999 as number,
    max: raw.max as number,
    throughputPerSec: raw.throughputPerSec as number,
    conditions: {
      freeMemMiB: conditions.freeMemMiB,
      swapUsedMiB: conditions.swapUsedMiB,
      loadAvg1m: conditions.loadAvg1m,
    },
    jwksFetches: jwks as number | null,
    ...(eld === undefined ? {} : { eldMaxMs: eld as number | null }),
  };
}

/** Fixed allowance per child: process start, tsx, variant build, key set warm-up and close. */
export const CHILD_TIMEOUT_BASE_MS = 60_000;
/**
 * Allowance per planned call (warm-up plus measured). The slowest observed
 * runs (L2 at N=32) take about 14 s for 22,000 calls, ~0.64 ms a call; 10 ms
 * a call is more than 15 times that, so only a hung child reaches it.
 */
export const CHILD_TIMEOUT_PER_CALL_MS = 10;

/** The kill timeout for one child: the fixed base plus the per-call allowance. */
export function childTimeoutMs(warm: number, measured: number): number {
  if (!(Number.isInteger(warm) && warm >= 0 && Number.isInteger(measured) && measured > 0)) {
    throw new Error(`latency-v2: bad call counts for a child timeout (warm ${warm}, measured ${measured})`);
  }
  return CHILD_TIMEOUT_BASE_MS + CHILD_TIMEOUT_PER_CALL_MS * (warm + measured);
}

/**
 * Absolute local path patterns a report must never contain: home and user
 * directories, mounts, temp directories, /opt, nvm installs, and Windows
 * drive paths (`C:\` or `C:/`, written `C:\\` inside JSON). A drive letter
 * must not follow another letter, so URL schemes such as `https://` pass.
 */
export const LOCAL_PATH_PATTERN =
  /\/Users\/|\/home\/|\/mnt\/|\/root\/|\/tmp\/|\/private\/tmp|\/opt\/|\.nvm\/versions|(?<![A-Za-z])[A-Za-z]:[\\/]/;

/** Whether `text` holds an absolute local path: the repo root itself, or any `LOCAL_PATH_PATTERN` match. */
export function containsLocalPath(text: string, repoRoot: string): boolean {
  return (repoRoot.length > 0 && text.includes(repoRoot)) || LOCAL_PATH_PATTERN.test(text);
}
