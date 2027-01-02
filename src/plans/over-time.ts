/**
 * Plans over time (ADR-003 §3; ADR-001 §4.6, §4.7 item 8): the sweep closes a plan that has expired, and the next
 * compaction leaves it out of its snapshot (`buildSnapshot` in src/journal/compaction.ts), as it leaves out every closed
 * plan that no dead letter names.
 *
 * Closing changes nothing about what a plan allows: it had expired, and every batch that uses a plan carries its expiry
 * (`notAfter`). It writes no evidence record, as a plan's expiry never had one. The person's admission record counts plans
 * by their expiry and isn't touched, so the limits and the unused-burst alert don't depend on the sweep.
 *
 * @since v2.0 (Phase 22)
 */
import type { CallHoldRecord } from '../holds/hold-store.js';
import { sweepInBatches } from '../session/over-time.js';
import type { Change, SweepFence } from '../session/over-time.js';
import type { StateStore } from '../state/store.js';
import type { PlanHoldRecord, PlanRecord } from './plan-store.js';

/** The most plans one sweep closes; the next one goes on. By default an hour's new plans are at most 10,000. */
export const SWEEP_PLANS = 4_096;

/**
 * Whether a hold still shows its plan, which then stays as it is: a plan hold, until the sweep deletes it (its view shows
 * the plan), and a call that is running or a dead letter, whose statement can't be rebuilt without the plan.
 */
function showsItsPlan(hold: CallHoldRecord | PlanHoldRecord): boolean {
  return hold.kind === 'plan' || hold.status === 'executing' || hold.status === 'uncertain';
}

/**
 * Close the plans that had expired at gate time `now`, at most {@link SWEEP_PLANS}, except those a hold still shows. Each
 * is closed at the version read, so one that a call on another copy charges meanwhile stays for the next sweep, and each
 * batch carries the sweep duty's fence.
 *
 * The plans are read before the holds: a run on approval that starts in between charges its plan in the batch that starts
 * it, so closing that plan is refused, and one that started before is seen.
 *
 * @since v2.0 (Phase 22)
 */
export async function sweepPlans(store: StateStore, { now, ...duty }: SweepFence & { readonly now: number }): Promise<void> {
  const expired: [string, number, PlanRecord][] = [];
  for await (const [key, { value, version }] of store.scan('plan/', { fresh: true })) {
    const plan = value as PlanRecord;
    if (plan.status !== 'closed' && now >= plan.expiresAt) expired.push([key, version, plan]);
  }
  if (expired.length === 0) return;
  const shown = new Set<string | null>();
  for await (const [, { value }] of store.scan('hold/', { fresh: true })) {
    const hold = value as CallHoldRecord | PlanHoldRecord;
    if (showsItsPlan(hold)) shown.add(hold.planId);
  }
  const changes = expired
    .filter(([, , plan]) => !shown.has(plan.id))
    .slice(0, SWEEP_PLANS)
    .map(([key, version, plan]): Change => ({ expect: { [key]: version }, put: { [key]: { ...plan, status: 'closed' } } }));
  await sweepInBatches(store, changes, duty);
}
