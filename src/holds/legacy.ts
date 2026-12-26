/**
 * The startup pass over holds and plans: what an earlier build wrote (21A contracts draft 4; A-26; N15; B-21A-29), and
 * what was made for another tool server or credential (21B contracts draft 5.5; A-21B-7).
 *
 * **Another tool server or credential** (21B). Every call hold, plan hold and plan keeps the binding of the copy that
 * made it (`UpstreamBinding`, `src/manifest/fingerprint.ts`). One whose binding isn't this copy's ends with the parts
 * below, under the rules `hold.upstream_changed` and `plan.upstream_changed`; a hold keeps `refusal:
 * 'upstream_changed'`. In proxy mode, one without a binding ends as `legacy`, since no server changed. In every case an
 * item past its `expiresAt` is left alone: nobody can use it, and the sweep ends an expired hold with its own record.
 *
 * **Several copies.** Once this copy's `writer` record is on disk, no copy of an older generation can create or approve
 * a hold or a plan (the generation fence), so one pass sees them all. A copy that reads a still newer generation during
 * its pass ends nothing more ({@link LegacyPassOptions.stopIfSuperseded}). A hold whose batch was already waiting for the
 * write lock when the newer generation's record landed can still end, since the holds' batches aren't fenced; that only
 * refuses an approval, never allows one.
 *
 * **Written before 21A.**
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
 * A hold already `executing` or `uncertain` is left to settle (in both cases), since a run may
 * have happened; every other status is final. One compare-and-set batch per
 * record, so every copy may run it and each record ends once. A content-key
 * switch due at the same start builds the same parts inside its closing
 * batches ({@link legacyHoldParts}, {@link legacyPlanParts}), so it never
 * closes a `v: 1` item without the record.
 *
 * @since v2.0 (Phase 21)
 */
import { randomBytes } from 'node:crypto';
import type { UpstreamBinding } from '../manifest/fingerprint.js';
import type { PlanHoldRecord, PlanRecord } from '../plans/plan-store.js';
import { buildCallerEvidence, withRecords } from '../state/records.js';
import type { EvidenceRecord, HoldEvent, StateStore } from '../state/store.js';
import type { CallHoldRecord, EndReason, HoldStore } from './hold-store.js';

/** Compare-and-set tries for one record: another copy or an approver changing it meanwhile re-reads it. */
const ATTEMPTS = 8;

/** What the pass ended for one reason, by kind. @since v2.0 (Phase 21) */
export interface EndedCounts {
  readonly holds: number;
  readonly planHolds: number;
  readonly plans: number;
}

/** What the pass ended: what an earlier build wrote and, when there was any, what was made for another tool server or credential. @since v2.0 (Phase 21) */
export interface LegacyReport extends EndedCounts {
  readonly changed?: EndedCounts;
}

/** A fresh decision ID for one record's end. */
export const legacyDecisionId = (): string => `lgc_${randomBytes(16).toString('base64url')}`;
const changedDecisionId = (): string => `upc_${randomBytes(16).toString('base64url')}`;

/** A record the pass reads: `hold/` holds call holds and plan holds, `plan/` plans. */
type Item = CallHoldRecord | PlanHoldRecord | PlanRecord;

/** An item's kind, as {@link EndedCounts} counts it. */
const countOf = (key: string, record: Item): keyof EndedCounts => (key.startsWith('plan/') ? 'plans' : (record as PlanHoldRecord).kind === 'plan' ? 'planHolds' : 'holds');

/**
 * Why the pass ends a stored item, or undefined when it leaves it: nobody can use it any more (decided, running,
 * uncertain, final or past its expiry), or it is this copy's own. An earlier build's item is asked first.
 */
function endOf(kind: keyof EndedCounts, record: Item, now: number, binding: UpstreamBinding | undefined): EndReason | undefined {
  // 'approved' is still usable for a plan; for a call hold only a `v: 1` record could say it.
  const live = record.status === 'pending' || (record.status === 'approved' && (kind === 'plans' || (kind === 'holds' && record.v === 1)));
  if (!live || now >= record.expiresAt) return undefined;
  if (record.v === 1) return 'legacy';
  const compared = binding?.compare(record.binding) ?? 'same';
  return compared === 'same' ? undefined : compared === 'unbound' ? 'legacy' : 'upstream_changed';
}

/** The parts of one record's end, ready for `withRecords`. */
export interface LegacyParts {
  readonly expect: Readonly<Record<string, number>>;
  readonly put: Readonly<Record<string, unknown>>;
  readonly evidence: readonly EvidenceRecord[];
  readonly events: readonly HoldEvent[];
}

/**
 * A plan closed with its record: the plan `closed`, one `plan` evidence
 * record (outcome `deny`, `plan.legacy` or `plan.upstream_changed`, the plan's
 * ID and policy hash, the caller's stored pseudonym and role).
 */
export function legacyPlanParts(key: string, version: number, record: PlanRecord, now: number, decisionId: string, reason: EndReason = 'legacy'): LegacyParts {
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
        rulesFired: [reason === 'legacy' ? 'plan.legacy' : 'plan.upstream_changed'],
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
 * A call hold expired, with the sweep's parts and its dedupe entry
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
  reason: EndReason = 'legacy',
): Promise<LegacyParts> {
  const parts = holds.expireParts(holds.holdIdOf(key, record), { key, version, record }, now, decisionId, reason);
  const expect: Record<string, number> = { ...parts.expect };
  const put: Record<string, unknown> = { ...parts.put };
  const dedupe = await store.get<{ readonly holdKey?: string }>(record.dedupeKey, { fresh: true });
  if (dedupe?.value.holdKey === key) {
    put[record.dedupeKey] = null;
    expect[record.dedupeKey] = dedupe.version;
  }
  return { expect, put, evidence: [parts.evidence], events: [parts.event] };
}

/** A plan hold expired with the sweep's plan-hold parts and the rule `plan.legacy` or `plan.upstream_changed`. */
export function legacyPlanHoldParts(holds: HoldStore, key: string, version: number, record: PlanHoldRecord, now: number, decisionId: string, reason: EndReason = 'legacy'): LegacyParts {
  return holds.planExpireParts(holds.holdIdOf(key, record), { key, version, record }, now, decisionId, reason);
}

/** What {@link runLegacyPass} reads and writes through. */
export interface LegacyPassOptions {
  /** The gate's store: its commits carry the upstream stamp, D9 and the evidence profile. */
  readonly store: StateStore;
  readonly holds: HoldStore;
  /** The gate's time. */
  readonly now: () => number;
  /** This copy's upstream; default none: only `v: 1` items end. */
  readonly binding?: UpstreamBinding | undefined;
  /**
   * Throws the start's refusal once this copy has read a higher configuration generation. Asked after every read and
   * every commit, since the holds' batches aren't fenced: past it, an item may be the newer generation's. Default never.
   */
  readonly stopIfSuperseded?: (() => void) | undefined;
}

/**
 * The pass: scan `hold/` and `plan/` fresh and end each record {@link endOf}
 * names, one compare-and-set batch each, its evidence record in it: a crash
 * leaves every item untouched or ended, and the next start ends the rest. A
 * record another copy ended first (or an approver decided) is read again and
 * judged as it is now. Resolves with what this copy ended; throws when a batch
 * is refused for any other reason (D9, a failed journal), a record can't be
 * built or a newer generation started, so a copy never serves with a hold or
 * plan it could not end.
 */
export async function runLegacyPass(options: LegacyPassOptions): Promise<LegacyReport> {
  const { store, holds, now, binding } = options;
  const stopIfSuperseded = options.stopIfSuperseded ?? ((): void => undefined);
  const none: EndedCounts = { holds: 0, planHolds: 0, plans: 0 };
  const ended: Record<EndReason, EndedCounts> = { legacy: none, upstream_changed: none };
  /** One item's end, or undefined when it isn't one to end any more. */
  const partsOf = (key: string, version: number, record: Item): { readonly reason: EndReason; readonly kind: keyof EndedCounts; readonly parts: LegacyParts | Promise<LegacyParts> } | undefined => {
    const at = now();
    const kind = countOf(key, record);
    const reason = endOf(kind, record, at, binding);
    if (reason === undefined) return undefined;
    const id = reason === 'legacy' ? legacyDecisionId() : changedDecisionId();
    const parts =
      kind === 'plans'
        ? legacyPlanParts(key, version, record as PlanRecord, at, id, reason)
        : kind === 'planHolds'
          ? legacyPlanHoldParts(holds, key, version, record as PlanHoldRecord, at, id, reason)
          : legacyHoldParts(holds, store, key, version, record as CallHoldRecord, at, id, reason);
    return { reason, kind, parts };
  };
  /** One record: read it fresh, build its end if it is still one to end, commit; again on a conflict. */
  const end = async (key: string): Promise<void> => {
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      const found = await store.get<Item>(key, { fresh: true });
      const ending = found === undefined ? undefined : partsOf(key, found.version, found.value);
      if (ending === undefined) return;
      const { expect, put, evidence, events } = await ending.parts;
      stopIfSuperseded();
      const result = await store.commit(withRecords({ expect, put }, { evidence, events }));
      if (result.ok) {
        const counts = ended[ending.reason];
        ended[ending.reason] = { ...counts, [ending.kind]: counts[ending.kind] + 1 };
        return;
      }
      stopIfSuperseded();
      // Another copy (or an approver) changed one of the records meanwhile: read it again.
      if (!result.conflict.startsWith('version:')) throw new Error(`MCPack: couldn't end a hold or plan ${WHOSE[ending.reason]} (${result.conflict}); start again.`);
    }
    throw new Error("MCPack: couldn't end a hold or plan from before this start: it kept changing; start again.");
  };
  const todo: string[] = [];
  for (const prefix of ['hold/', 'plan/']) {
    for await (const [key, entry] of store.scan(prefix, { fresh: true })) {
      const record = entry.value as Item;
      if (endOf(countOf(key, record), record, now(), binding) !== undefined) todo.push(key);
    }
  }
  for (const key of todo) await end(key);
  stopIfSuperseded();
  const { legacy, upstream_changed: changed } = ended;
  return Object.freeze({ ...legacy, ...(changed === none ? {} : { changed }) });
}

/** Whose item a refusal is about. */
const WHOSE: Readonly<Record<EndReason, string>> = Object.freeze({
  legacy: 'written before 21A',
  upstream_changed: 'made for another tool server or credential',
});
