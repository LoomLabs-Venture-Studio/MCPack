/**
 * Usage windows: the per-person rolling caps (ADR-003 §1 check 6; TM-11) and
 * the cumulative usage behind the approval threshold (ADR-003 §3a; G8).
 *
 * A window record is a short list of time buckets, each with the calls and
 * the measure reserved in it. A bucket is `max(1 s, window / 64)` wide, so a
 * record never holds more than 65 buckets, whatever the traffic. A bucket
 * counts while any part of it lies inside the window, so a sum can only run
 * high, by at most one bucket's width, never low.
 *
 * A release takes back what was reserved from the bucket it was reserved in.
 * Once that bucket has left the window, a release changes nothing current
 * (SP-3). Whether a change charges or releases is an explicit argument, never
 * read from the sign of the amounts (D-18-39), and no bucket goes below zero.
 *
 * Pure functions over plain data: the reservation batch (`reserve.ts`) reads,
 * changes and writes the records under one compare-and-set.
 *
 * @since v2.0 (Phase 18)
 */
import type { NormalisedRulebook, RollingCap } from '../rulebook/types.js';

/** Most buckets in a window. */
const BUCKETS_PER_WINDOW = 64;

/** One bucket: its start (gate time, ms), and the calls and measure reserved in it. */
export type Bucket = readonly [start: number, calls: number, measure: number];

/**
 * A stored usage window: buckets in start order, and the window's width, so
 * the sweep can tell when every bucket has left it (D-18-44).
 *
 * @since v2.0 (Phase 18)
 */
export interface WindowRecord {
  readonly v: 1;
  readonly buckets: readonly Bucket[];
  /** Absent only on the empty window nothing was written to yet. */
  readonly windowSeconds?: number;
}

/** Calls and measure in a window. */
export interface WindowSum {
  readonly calls: number;
  readonly measure: number;
}

/** An empty window. */
export const EMPTY_WINDOW: WindowRecord = Object.freeze({ v: 1, buckets: Object.freeze([]) as readonly Bucket[] });

/** A bucket's width in ms for a window of `windowSeconds`. */
export function bucketWidth(windowSeconds: number): number {
  return Math.max(1000, Math.ceil((windowSeconds * 1000) / BUCKETS_PER_WINDOW));
}

/** The start of the bucket `now` falls in. */
export function bucketOf(now: number, windowSeconds: number): number {
  const width = bucketWidth(windowSeconds);
  return Math.floor(now / width) * width;
}

/** Whether a bucket still overlaps the window ending at `now`. */
function live(start: number, now: number, windowSeconds: number): boolean {
  return start + bucketWidth(windowSeconds) > now - windowSeconds * 1000;
}

/** The record without buckets that have left the window. */
export function prune(record: WindowRecord, now: number, windowSeconds: number): WindowRecord {
  const kept = record.buckets.filter(([start]) => live(start, now, windowSeconds));
  return kept.length === record.buckets.length ? record : { v: 1, buckets: kept, windowSeconds };
}

/** Calls and measure reserved in the window ending at `now`. */
export function sumWindow(record: WindowRecord, now: number, windowSeconds: number): WindowSum {
  let calls = 0;
  let measure = 0;
  for (const [start, c, m] of record.buckets) {
    if (!live(start, now, windowSeconds)) continue;
    calls += c;
    measure += m;
  }
  return { calls, measure };
}

/** Whether a window change adds (a reservation) or takes back (a release). */
export type WindowChange = 'charge' | 'release';

/** A usage amount as a change uses it: a negative or non-finite amount counts as 0. */
const amount = (value: number): number => (Number.isFinite(value) && value > 0 ? value : 0);

/**
 * Charge or release calls and measure in the bucket starting at `start`,
 * after pruning (D-18-39). The direction is `change`, never the sign of
 * `delta`: a negative or non-finite amount counts as 0, so a charge never
 * lowers a bucket and a release never raises one. A release whose bucket has
 * left the window, or is gone, changes nothing; no bucket goes below zero.
 * The result records the window's width.
 */
export function addTo(
  record: WindowRecord,
  start: number,
  delta: WindowSum,
  now: number,
  windowSeconds: number,
  change: WindowChange,
): WindowRecord {
  const pruned = prune(record, now, windowSeconds);
  const buckets = [...pruned.buckets];
  const at = buckets.findIndex(([s]) => s === start);
  const calls = amount(delta.calls);
  const measure = amount(delta.measure);
  if (at === -1) {
    if (change === 'release' || !live(start, now, windowSeconds)) return { v: 1, buckets, windowSeconds };
    buckets.push([start, calls, measure]);
    buckets.sort((a, b) => a[0] - b[0]);
  } else {
    const [, c, m] = buckets[at]!;
    buckets[at] =
      change === 'release' ? [start, Math.max(0, c - calls), Math.max(0, m - measure)] : [start, c + calls, m + measure];
  }
  return { v: 1, buckets, windowSeconds };
}

/**
 * Whether a stored window has nothing left in it at `now`: every bucket has
 * left the window, so the sweep may delete it (D-18-44). A record without its
 * window's width is never judged empty.
 */
export function isSpent(record: WindowRecord, now: number): boolean {
  const width = record.windowSeconds;
  return typeof width === 'number' && width > 0 && prune(record, now, width).buckets.length === 0;
}

/**
 * The rolling caps that apply to a call of `tool` by a caller with `role`:
 * caps naming the tool, and naming the role when the cap is limited to roles.
 */
export function rollingCapsFor(
  rulebook: NormalisedRulebook | undefined,
  tool: string,
  role: string | undefined,
): readonly RollingCap[] {
  if (rulebook === undefined) return [];
  return rulebook.rollingCaps.filter(
    (cap) => cap.tools.includes(tool) && (cap.roles === undefined || (role !== undefined && cap.roles.includes(role))),
  );
}

/** Whether one more call with `measure` stays within the cap, given the window's sum. */
export function capHasRoom(cap: RollingCap, sum: WindowSum, measure: number): boolean {
  if (cap.calls !== undefined && sum.calls + 1 > cap.calls) return false;
  if (cap.measure !== undefined && sum.measure + measure > cap.measure) return false;
  return true;
}
