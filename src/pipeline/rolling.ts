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
 * (SP-3).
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
 * A stored usage window: buckets in start order.
 *
 * @since v2.0 (Phase 18)
 */
export interface WindowRecord {
  readonly v: 1;
  readonly buckets: readonly Bucket[];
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
  return kept.length === record.buckets.length ? record : { v: 1, buckets: kept };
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

/**
 * Add calls and measure to the bucket starting at `start` (a negative delta
 * releases), after pruning. A release whose bucket has left the window, or
 * is gone, changes nothing; no bucket goes below zero.
 */
export function addTo(
  record: WindowRecord,
  start: number,
  delta: WindowSum,
  now: number,
  windowSeconds: number,
): WindowRecord {
  const pruned = prune(record, now, windowSeconds);
  const buckets = [...pruned.buckets];
  const at = buckets.findIndex(([s]) => s === start);
  const releasing = delta.calls < 0 || delta.measure < 0;
  if (at === -1) {
    if (releasing || !live(start, now, windowSeconds)) return pruned;
    buckets.push([start, delta.calls, delta.measure]);
    buckets.sort((a, b) => a[0] - b[0]);
  } else {
    const [, c, m] = buckets[at]!;
    buckets[at] = [start, Math.max(0, c + delta.calls), Math.max(0, m + delta.measure)];
  }
  return { v: 1, buckets };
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
