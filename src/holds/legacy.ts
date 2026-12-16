/**
 * Holds and plans written before 21A are ended at the first 21A start
 * (contracts draft 4; A-26; N15; B-21A-29).
 *
 * A `v: 1` record can't say how many engines held it, whether its alternates
 * applied to an engine's role, or whether a plan's engine obligation was
 * counted. So at its start, after its `writer` record, a 21A copy ends what
 * it can't judge, each with its evidence record:
 *
 * - a `v: 1` call hold `pending` or `approved` expires as the sweep expires
 *   one ({@link HoldStore.expireParts}: its `expired` record, its sealed
 *   request deleted, a `hold.expired` event, its dedupe entry freed) with the
 *   rule `hold.legacy`;
 * - a `v: 1` plan hold `pending` expires the same way with
 *   `plan.legacy`;
 * - a `v: 1` plan `pending` or `approved` is closed with a `plan` record
 *   (outcome `deny`, rule `plan.legacy`, its plan ID).
 *
 * A hold already `executing` or `uncertain` is left to settle, since a run may
 * have happened; every other status is final. One compare-and-set batch per
 * record, so every copy may run it and each record ends once. A content-key
 * switch due at the same start builds the same parts inside its closing
 * batches ({@link legacyHoldParts}, {@link legacyPlanParts}), so it never
 * closes a `v: 1` item without the record.
 *
 * @since v2.0 (Phase 21)
 */
import { randomBytes } from 'node:crypto';
import type { PlanHoldRecord, PlanRecord } from '../plans/plan-store.js';
import { buildCallerEvidence, withRecords } from '../state/records.js';
import type { CommitBatch, EvidenceRecord, HoldEvent, StateStore } from '../state/store.js';
import type { CallHoldRecord, HoldStore } from './hold-store.js';

/** Compare-and-set tries for one record: another copy or an approver changing it meanwhile re-reads it. */
const ATTEMPTS = 8;

/** What the pass ended, by kind. @since v2.0 (Phase 21) */
export interface LegacyReport {
  readonly holds: number;
  readonly planHolds: number;
  readonly plans: number;
}

/** A fresh decision ID for one record's end. */
export const legacyDecisionId = (): string => `lgc_${randomBytes(16).toString('base64url')}`;

/** Whether a call hold, as stored, is one the pass ends: `v: 1`, `pending` or `approved`. */
export const endsLegacyHold = (record: Pick<CallHoldRecord, 'v' | 'status'>): boolean => record.v === 1 && (record.status === 'pending' || record.status === 'approved');

/** Whether a plan hold, as stored, is one the pass ends: `v: 1` and `pending`. */
export const endsLegacyPlanHold = (record: Pick<PlanHoldRecord, 'v' | 'status'>): boolean => record.v === 1 && record.status === 'pending';

/** Whether a plan, as stored, is one the pass ends: `v: 1` and not `closed`. */
export const endsLegacyPlan = (record: Pick<PlanRecord, 'v' | 'status'>): boolean => record.v === 1 && record.status !== 'closed';

/** The parts of one record's end, ready for `withRecords`. */
export interface LegacyParts {
  readonly expect: Readonly<Record<string, number>>;
  readonly put: Readonly<Record<string, unknown>>;
  readonly evidence: readonly EvidenceRecord[];
  readonly events: readonly HoldEvent[];
}

/**
 * A `v: 1` plan closed with its record: the plan `closed`, one `plan` evidence
 * record (outcome `deny`, `plan.legacy`, the plan's ID and policy hash, the
 * caller's stored pseudonym and role).
 */
export function legacyPlanParts(key: string, version: number, record: PlanRecord, now: number, decisionId: string): LegacyParts {
  return {
    expect: { [key]: version },
    put: { [key]: { ...record, status: 'closed' } },
    evidence: [
      buildCallerEvidence({
        ts: now,
        phase: 'plan',
        decisionId: `${decisionId}.plan`,
        principalKey: record.principalKey,
        role: record.role,
        tool: 'declare_intent',
        argHash: null,
        outcome: 'deny',
        rulesFired: ['plan.legacy'],
        planId: record.id,
        holdId: null,
        policyHash: record.policyHash,
        facts: null,
      }),
    ],
    events: [],
  };
}

/**
 * A `v: 1` call hold expired, with the sweep's parts and its dedupe entry
 * freed while it still points at the hold. Reads the dedupe entry fresh.
 */
export async function legacyHoldParts(
  holds: HoldStore,
  store: Pick<StateStore, 'get'>,
  key: string,
  version: number,
  record: CallHoldRecord,
  now: number,
  decisionId: string,
): Promise<LegacyParts> {
  const parts = holds.expireParts(holds.holdIdOf(key, record), { key, version, record }, now, decisionId, true);
  const expect: Record<string, number> = { ...parts.expect };
  const put: Record<string, unknown> = { ...parts.put };
  const dedupe = await store.get<{ readonly holdKey?: string }>(record.dedupeKey, { fresh: true });
  if (dedupe?.value.holdKey === key) {
    put[record.dedupeKey] = null;
    expect[record.dedupeKey] = dedupe.version;
  }
  return { expect, put, evidence: [parts.evidence], events: [parts.event] };
}

/** A `v: 1` plan hold expired with the sweep's plan-hold parts and the rule `plan.legacy`. */
export function legacyPlanHoldParts(holds: HoldStore, key: string, version: number, record: PlanHoldRecord, now: number, decisionId: string): LegacyParts {
  const parts = holds.planExpireParts(holds.holdIdOf(key, record), { key, version, record }, now, decisionId, true);
  return parts;
}

/** What {@link runLegacyPass} reads and writes through. */
export interface LegacyPassOptions {
  /** The gate's store: its commits carry the upstream stamp, D9 and the evidence profile. */
  readonly store: StateStore;
  readonly holds: HoldStore;
  /** The gate's time. */
  readonly now: () => number;
}

/**
 * The pass: scan `hold/` and `plan/` fresh and end each record the draft
 * names, one compare-and-set batch each. A record another copy ended first (or
 * an approver decided) is read again and judged as it is now. Resolves with
 * what this copy ended; throws when a batch is refused for any other reason
 * (D9, a failed journal) or a record can't be ended, so a copy never serves
 * with a pre-21A hold or plan it could not end.
 */
export async function runLegacyPass(options: LegacyPassOptions): Promise<LegacyReport> {
  const { store, holds, now } = options;
  let ended = { holds: 0, planHolds: 0, plans: 0 };
  /** One record: read it fresh, build its end if it is still one to end, commit; again on a conflict. */
  const end = async (key: string, kind: 'hold' | 'plan'): Promise<void> => {
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      const found = await store.get<CallHoldRecord | PlanHoldRecord | PlanRecord>(key, { fresh: true });
      if (found === undefined) return;
      const at = now();
      const decisionId = legacyDecisionId();
      let parts: LegacyParts;
      let count: keyof LegacyReport;
      if (kind === 'plan') {
        const record = found.value as PlanRecord;
        if (!endsLegacyPlan(record)) return;
        parts = legacyPlanParts(key, found.version, record, at, decisionId);
        count = 'plans';
      } else if ((found.value as { kind?: unknown }).kind === 'plan') {
        const record = found.value as PlanHoldRecord;
        if (!endsLegacyPlanHold(record)) return;
        parts = legacyPlanHoldParts(holds, key, found.version, record, at, decisionId);
        count = 'planHolds';
      } else {
        const record = found.value as CallHoldRecord;
        if (!endsLegacyHold(record)) return;
        parts = await legacyHoldParts(holds, store, key, found.version, record, at, decisionId);
        count = 'holds';
      }
      const batch: CommitBatch = withRecords({ expect: parts.expect, put: parts.put }, { evidence: parts.evidence, events: parts.events });
      const result = await store.commit(batch);
      if (result.ok) {
        ended = { ...ended, [count]: ended[count] + 1 };
        return;
      }
      // Another copy (or an approver) changed one of the records meanwhile: read it again.
      if (!result.conflict.startsWith('version:')) throw new Error(`MCPack: couldn't end a hold or plan written before 21A (${result.conflict}); start again.`);
    }
    throw new Error("MCPack: couldn't end a hold or plan written before 21A: it kept changing; start again.");
  };
  const todo: [string, 'hold' | 'plan'][] = [];
  for await (const [key, entry] of store.scan('hold/', { fresh: true })) {
    const record = entry.value as CallHoldRecord | PlanHoldRecord;
    if (record.kind === 'plan' ? endsLegacyPlanHold(record) : endsLegacyHold(record)) todo.push([key, 'hold']);
  }
  for await (const [key, entry] of store.scan('plan/', { fresh: true })) {
    if (endsLegacyPlan(entry.value as PlanRecord)) todo.push([key, 'plan']);
  }
  for (const [key, kind] of todo) await end(key, kind);
  return Object.freeze(ended);
}
