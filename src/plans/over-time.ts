/**
 * Plans, and people's admission records, over time.
 *
 * **Plans** (ADR-003 §3; ADR-001 §4.6, §4.7 item 8): the sweep closes a plan that has expired, and the next
 * compaction leaves it out of its snapshot (`buildSnapshot` in src/journal/compaction.ts), as it leaves out every closed
 * plan that no dead letter names.
 *
 * Closing changes nothing about what a plan allows: it had expired, and every batch that uses a plan carries its expiry
 * (`notAfter`). It writes no evidence record, as a plan's expiry never had one. The person's admission record counts plans
 * by their expiry and isn't touched, so the limits and the unused-burst alert don't depend on the sweep.
 *
 * **Admission records**, one for each person who ever declared a plan or had a call held: the sweep deletes one that has
 * limited nobody for {@link RESET_REACH_MS}. No record is the same then, whatever is asked ({@link isSpentAdmission}).
 *
 * **Without a sweep.** A gate with no rulebook, no risk engine and no journal keeps both in memory until the process ends.
 * It has no sweep and no timer: each `declare_intent` looks at a few of them instead ({@link createDeclared}).
 *
 * @since v2.0 (Phase 22)
 */
import type { CallHoldRecord } from '../holds/hold-store.js';
import { sweepInBatches } from '../session/over-time.js';
import type { Change, SweepFence } from '../session/over-time.js';
import type { AdmissionLimits } from '../rulebook/types.js';
import type { StateStore } from '../state/store.js';
import { isSpentAdmission, USER_ADMISSION_PREFIX, WATCH_USER_ADMISSION_PREFIX } from './admission.js';
import type { UnusedBurstSetting, UserAdmission } from './admission.js';
import type { PlanHoldRecord, PlanRecord } from './plan-store.js';

/** The most plans one sweep closes, and the most admission records it deletes; the next one goes on. By default an hour's new plans are at most 10,000. */
export const SWEEP_PLANS = 4_096;

/**
 * How far back a clock reset can take the gate's time and still find every limit as it was: 31 days, a clock set a month
 * ahead. The sweep judges an admission record as of that long ago, so a deleted one would limit nobody after the reset either.
 */
export const RESET_REACH_MS = 31 * 24 * 3_600_000;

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

/** What decides whether a person's admission record still limits anybody. */
export interface AdmissionSettings {
  /** The limits of every role (`everyLimit`). */
  readonly limits: readonly AdmissionLimits[];
  readonly burst: UnusedBurstSetting;
}

/** Whether the value is a person's record as MCPack writes it, as far as it is read here and at a clock reset. Any other one stays. */
export function isAdmission(value: unknown): value is UserAdmission {
  const user = value as Partial<UserAdmission> | null;
  return [user?.open, user?.holds, user?.aboveCap, user?.unused].every(Array.isArray) && typeof user?.rate?.tokens === 'number';
}

/**
 * Delete the admission records, enforce's and watch's, that have limited nobody for {@link RESET_REACH_MS} at gate time
 * `now`, at most {@link SWEEP_PLANS}. Each is deleted at the version read, so one that a declare or a held call writes
 * meanwhile stays, and a declare that read it before the delete reads again. Each batch carries the sweep duty's fence.
 *
 * @since v2.0 (Phase 22)
 */
export async function sweepAdmission(store: StateStore, { now, limits, burst, ...duty }: SweepFence & AdmissionSettings & { readonly now: number }): Promise<void> {
  const spent: Change[] = [];
  for (const prefix of [USER_ADMISSION_PREFIX, WATCH_USER_ADMISSION_PREFIX]) {
    for await (const [key, { value, version }] of store.scan(prefix)) {
      if (isAdmission(value) && isSpentAdmission(value, now - RESET_REACH_MS, limits, burst)) spent.push({ expect: { [key]: version }, put: { [key]: null } });
    }
  }
  await sweepInBatches(store, spent.slice(0, SWEEP_PLANS), duty);
}

/** How many records one declare looks at. It writes two at most, so the ended ones stay fewer than the others. */
export const DECLARE_LOOKS = 4;

/** What the declares of a gate without a sweep wrote, and the letting go of it. */
export interface Declared {
  /** A declare has written this plan or admission record. Not before it has: a look that finds no record forgets the key. */
  add(key: string): void;
  /** Delete what has ended among the {@link DECLARE_LOOKS} records that have waited longest; the others wait again. */
  look(now: number): Promise<void>;
}

/**
 * For a gate with no sweep. Its store is in memory and no clock reset reaches it, so a record goes as soon as it has ended.
 * No call reads a plan there (only a rulebook makes a tool need one), and nothing else such a gate stores adds up.
 *
 * @since v2.0 (Phase 22)
 */
export function createDeclared(store: StateStore, { limits, burst }: AdmissionSettings): Declared {
  /** The keys, the one that has waited longest first. */
  const waiting = new Set<string>();
  const ended = (key: string, value: unknown, now: number): boolean =>
    key.startsWith('plan/') ? now >= (value as PlanRecord).expiresAt : isSpentAdmission(value as UserAdmission, now, limits, burst);
  return Object.freeze({
    add: (key) => void waiting.add(key),
    async look(now) {
      const turn: string[] = [];
      for (const key of waiting) if (turn.push(key) === DECLARE_LOOKS) break;
      // Out first, and back at the end unless gone: a declare that writes one meanwhile adds it again.
      for (const key of turn) waiting.delete(key);
      const back = new Set(turn);
      try {
        const expect: Record<string, number> = {};
        const put: Record<string, null> = {};
        for (const key of turn) {
          const found = await store.get(key);
          if (found === undefined) back.delete(key);
          else if (ended(key, found.value, now)) {
            expect[key] = found.version;
            put[key] = null;
          }
        }
        const gone = Object.keys(put);
        if (gone.length > 0 && (await store.commit({ expect, put })).ok) for (const key of gone) back.delete(key);
      } finally {
        for (const key of back) waiting.add(key);
      }
    },
  } satisfies Declared);
}
