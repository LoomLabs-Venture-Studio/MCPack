/**
 * The startup pass over holds and plans: what an earlier build wrote (21A contracts draft 4; A-26; N15; B-21A-29), and
 * what was made for another tool server or credential (21B contracts draft 5.5; A-21B-7).
 *
 * **Another tool server or credential** (21B). Every call hold, plan hold and plan keeps the binding of the copy that
 * made it (`UpstreamBinding`, `src/manifest/fingerprint.ts`). One whose binding isn't this copy's ends with the parts
 * below, under the rules `hold.upstream_changed` and `plan.upstream_changed`; a hold keeps `refusal:
 * 'upstream_changed'`. A waiting call ends with its plan (21D): when the plan names another server that changed, the call
 * is `changed` too, though its own server is the same ({@link UpstreamBinding.compare} says why). Calls are ended before
 * plans, so a pass that stops part-way never leaves a call whose plan it has closed. In proxy mode, one without a binding ends as `legacy`, since no server changed. In every case an
 * item past its `expiresAt` is left alone: nobody can use it, and the sweep ends an expired hold with its own record.
 *
 * **Its person's limits** are given back in the same batch ({@link limitParts}), so asking again works at once.
 *
 * **A record that can't be made** ({@link canRecord}): after a principal or a request key changed, an item may name a key
 * the journal no longer takes or this copy doesn't have. It is ended all the same, with no record, no event and no limits
 * given back, and counted ({@link LegacyReport.unrecorded}): refusing would refuse every start. That is asked of the item
 * and the keys, before anything is built; any other failure still refuses the start.
 *
 * **What it leaves but the rulebook blocks** (21D). An item made under another rulebook is neither ended nor changed: with
 * that rulebook back it can be used again, until it expires or its limits are used up. The pass counts such items in the scan it makes anyway
 * ({@link LegacyReport.blocked}), and the dead letters that no role may settle ({@link LegacyReport.unsettleable}).
 *
 * **Several copies.** Once this copy's `writer` record is on disk, no copy of an older generation can create or approve
 * a hold or a plan (the generation fence), so one pass sees them all. A copy that reads a still newer generation during
 * its pass ends nothing more ({@link LegacyPassOptions.stopIfSuperseded}). A hold, or a plan ended without a
 * record, whose batch was already waiting for the write lock when the newer generation's record landed can still end,
 * since those batches aren't fenced; that only refuses an approval, never allows one.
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
 * switch due at the same start asks the same question ({@link endReason}) and
 * builds the same end ({@link itemEnd}) inside its closing batches
 * (`src/journal/switch.ts`).
 *
 * @since v2.0 (Phase 21)
 */
import { randomBytes } from 'node:crypto';
import { SealOpenError } from '../crypto/seal.js';
import { parseKeyedDigest } from '../journal/format.js';
import type { Digest } from '../crypto/digest.js';
import type { UpstreamBinding } from '../manifest/fingerprint.js';
import { giveBack, USER_ADMISSION_PREFIX, WATCH_USER_ADMISSION_PREFIX } from '../plans/admission.js';
import type { AdmissionReturn, UserAdmission } from '../plans/admission.js';
import { admissionKeyOfPerson } from '../plans/plan-store.js';
import type { PlanHoldRecord, PlanRecord } from '../plans/plan-store.js';
import { underAnotherRulebook } from '../rulebook/validate.js';
import { buildCallerEvidence, withRecords } from '../state/records.js';
import type { EvidenceRecord, HoldEvent, StateStore } from '../state/store.js';
import { deadLetterEnded } from './hold-store.js';
import type { CallHoldRecord, EndReason, HoldStore } from './hold-store.js';

/** Compare-and-set tries for one record: another copy or an approver changing it meanwhile re-reads it. */
const ATTEMPTS = 8;

/** How many items of each kind: those ended with a record for one reason, or those the rulebook blocks. @since v2.0 (Phase 21) */
export interface EndedCounts {
  readonly holds: number;
  readonly planHolds: number;
  readonly plans: number;
}

/** Nothing ended. */
export const NONE_ENDED: EndedCounts = Object.freeze({ holds: 0, planHolds: 0, plans: 0 });

/**
 * What the pass ended: what an earlier build wrote and, when there was any, what was made for another tool server or
 * credential, and how many of either kind it ended without a record of their own ({@link canRecord}), counted only there.
 * And what it left: `blocked`, the items that wait or are open but were made under another rulebook, and `unsettleable`, the
 * dead letters within their retention that no role may settle. Each only when there was any.
 *
 * @since v2.0 (Phase 21)
 */
export interface LegacyReport extends EndedCounts {
  readonly changed?: EndedCounts;
  readonly unrecorded?: number;
  readonly blocked?: EndedCounts;
  readonly unsettleable?: number;
}

/** A record the pass reads: `hold/` holds call holds and plan holds, `plan/` plans. */
export type StoredItem = CallHoldRecord | PlanHoldRecord | PlanRecord;

/** An item's kind, as {@link EndedCounts} counts it. */
export const kindOf = (record: StoredItem): keyof EndedCounts => (!('kind' in record) ? 'plans' : record.kind === 'plan' ? 'planHolds' : 'holds');

/** The stored plans by their IDs, whatever their status, for {@link endReason}. A plan's tools and binding never change. */
export type PlansById = ReadonlyMap<string, PlanRecord>;

/** Whether somebody can still approve or use an item: it waits for its approver, or is an approved plan, and hasn't expired. */
function isOpen(record: StoredItem, now: number): boolean {
  const kind = kindOf(record);
  // 'approved' is still usable for a plan; for a call hold only a `v: 1` record could say it.
  const live = record.status === 'pending' || (record.status === 'approved' && (kind === 'plans' || (kind === 'holds' && record.v === 1)));
  return live && now < record.expiresAt;
}

/**
 * Why a startup ends a stored item, or undefined when it leaves it: nobody can use it any more (decided, running,
 * uncertain, final or past its expiry), or it is this copy's own. An earlier build's item is asked first. A held call is
 * compared through its plan too, which `plans` has.
 */
export function endReason(record: StoredItem, now: number, binding: UpstreamBinding | undefined, plans: PlansById): EndReason | undefined {
  if (!isOpen(record, now)) return undefined;
  if (record.v === 1) return 'legacy';
  const plan = 'planId' in record && record.kind === 'call' && record.planId !== null ? plans.get(record.planId) : undefined;
  const compared = binding?.compare(record, plan) ?? 'same';
  return compared === 'same' ? undefined : compared === 'unbound' ? 'legacy' : 'upstream_changed';
}

/** What an item's end is built from. */
export interface EndSource {
  readonly store: Pick<StateStore, 'get'>;
  /** Not needed for a plan. */
  readonly holds: HoldStore | undefined;
  /** The principal key the journal takes pseudonyms under now. */
  readonly principalKeyId: string;
}

/**
 * Whether an item's own record can be made (21B draft §5.5), asked of its cause alone:
 *
 * - **Its pseudonym.** The journal takes one only under its active principal key. A plan keeps the key it was made under,
 *   and so does a hold whose request a principal-key change couldn't open.
 * - **A hold's ID,** which its record and event name, is sealed under a request key. A call hold says which bytes that key
 *   had; a plan hold doesn't, so when it names a loaded key, only opening the ID tells whether it is still the same key.
 */
function canRecord(from: EndSource, key: string, record: StoredItem): boolean {
  const pseudonym = parseKeyedDigest(record.principalKey);
  if (pseudonym !== null && pseudonym.keyId !== from.principalKeyId) return false;
  if (!('kind' in record) || record.sealedId === undefined) return true;
  const sealedUnder = from.holds!.requestKey().byId(record.sealedId.split(':')[1]!);
  if (sealedUnder === undefined) return false;
  if (record.kind === 'call') return record.sealKeyId !== sealedUnder.id || record.sealKeyCheck === sealedUnder.checkValue;
  try {
    from.holds!.holdIdOf(key, record);
    return true;
  } catch (error) {
    if (error instanceof SealOpenError) return false;
    throw error;
  }
}

/** What an item gives back, and the admission record that counted it. */
export interface LimitReturn extends AdmissionReturn {
  readonly from: string;
}

/**
 * What an ended item gives back: a plan its open entry, a waiting hold its pending entry, and the above-cap request, if it
 * was one, once: by the plan hold while it waits, by the plan once that hold is approved. A `v: 1` call hold already
 * approved stopped counting then (D-18-49).
 */
function returnsOf(key: string, record: StoredItem): readonly LimitReturn[] {
  if (!('kind' in record)) {
    const from = admissionKeyOfPerson(record.userKey, record.watch === undefined ? USER_ADMISSION_PREFIX : WATCH_USER_ADMISSION_PREFIX);
    return [{ from, planKey: key, ...(record.status === 'approved' && record.holdKey !== undefined ? { aboveCapAt: record.createdAt } : {}) }];
  }
  if (record.status !== 'pending') return [];
  const from = admissionKeyOfPerson(record.userKey);
  return [record.kind === 'plan' ? { from, until: record.countsUntil, aboveCapAt: record.createdAt } : { from, until: record.expiresAt }];
}

/** The batch parts that give `returns` back, each admission record read fresh and written once; none when nothing is there. */
export async function limitParts(store: Pick<StateStore, 'get'>, returns: readonly LimitReturn[]): Promise<{ readonly expect: Record<string, number>; readonly put: Record<string, unknown> }> {
  const expect: Record<string, number> = {};
  const put: Record<string, unknown> = {};
  for (const item of returns) {
    const { from } = item;
    const found = Object.hasOwn(put, from) ? { version: expect[from]!, value: put[from] as UserAdmission } : await store.get<UserAdmission>(from, { fresh: true });
    const next = found === undefined ? undefined : giveBack(found.value, item);
    if (found === undefined || next === found.value) continue;
    expect[from] = found.version;
    put[from] = next;
  }
  return { expect, put };
}

/** One item's end, ready for `withRecords`, with what it gives back ({@link limitParts}) for the same batch. */
export interface ItemEnd {
  readonly kind: keyof EndedCounts;
  /** False when its record can't be made: `evidence`, `events` and `returns` are then empty. */
  readonly recorded: boolean;
  readonly expect: Readonly<Record<string, number>>;
  readonly put: Readonly<Record<string, unknown>>;
  readonly evidence: readonly EvidenceRecord[];
  readonly events: readonly HoldEvent[];
  readonly returns: readonly LimitReturn[];
}

/**
 * One item's end for `reason`: a plan `closed`, with one `plan` record (outcome `deny`, the plan's ID and policy hash, the
 * caller's stored pseudonym and role); a hold `expired` with the sweep's parts, a call hold's dedupe entry freed while it
 * still points at the hold (read fresh).
 */
export async function itemEnd(from: EndSource, key: string, version: number, record: StoredItem, reason: EndReason, now: number): Promise<ItemEnd> {
  const kind = kindOf(record);
  const decisionId = `${reason === 'legacy' ? 'lgc' : 'upc'}_${randomBytes(16).toString('base64url')}`;
  const recorded = canRecord(from, key, record);
  const end = (parts: Pick<ItemEnd, 'expect' | 'put'> & Partial<ItemEnd>): ItemEnd =>
    recorded ? { kind, recorded, evidence: [], events: [], returns: returnsOf(key, record), ...parts } : { kind, recorded, expect: parts.expect, put: parts.put, evidence: [], events: [], returns: [] };
  if (!('kind' in record)) {
    return end({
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
    });
  }
  const holds = from.holds!;
  // Without a record nothing names the hold, whose ID may be what can't be read.
  const holdId = recorded ? holds.holdIdOf(key, record) : '';
  if (record.kind === 'plan') return end(holds.planExpireParts(holdId, { key, version, record }, now, decisionId, reason));
  const { expect, put, evidence, event } = holds.expireParts(holdId, { key, version, record }, now, decisionId, reason);
  const dedupe = await from.store.get<{ readonly holdKey?: string }>(record.dedupeKey, { fresh: true });
  const freed = dedupe?.value.holdKey === key;
  return end({
    expect: freed ? { ...expect, [record.dedupeKey]: dedupe.version } : expect,
    put: freed ? { ...put, [record.dedupeKey]: null } : put,
    evidence: [evidence],
    events: [event],
  });
}

/** What the rulebook in force decides about the items the pass leaves. */
export interface RulesInForce {
  /** Its hash; the hash of null for a risk engine without a rulebook. */
  readonly policyHash: Digest;
  /** The roles that may act on a tool's dead letters. */
  readonly deadLetterRoles: (tool: string) => readonly string[];
}

/** What {@link runLegacyPass} reads and writes through. */
export interface LegacyPassOptions {
  /** The gate's store: its commits carry the upstream stamp, D9 and the evidence profile. */
  readonly store: StateStore;
  readonly holds: HoldStore;
  /** The gate's time. */
  readonly now: () => number;
  /** This copy's upstreams; default none: only `v: 1` items end. */
  readonly binding?: UpstreamBinding | undefined;
  /**
   * Counts what these rules block. Default none, for a watch copy: it approves and settles nothing whatever its rulebook
   * says, and refuses no call for its plan.
   */
  readonly rules?: RulesInForce | undefined;
  /**
   * Throws the start's refusal once this copy has read a higher configuration generation. Asked after every read and
   * every commit, since not every batch is fenced: past it, an item may be the newer generation's. Default never.
   */
  readonly stopIfSuperseded?: (() => void) | undefined;
}

/**
 * The pass: scan `hold/` and `plan/` fresh and end each record {@link endReason}
 * names, one compare-and-set batch each, its evidence record and its person's
 * limits in it: a crash leaves every item untouched or ended whole, and the
 * next start ends the rest. A record another copy ended first (or an approver
 * decided) is read again and judged as it is now. Resolves with what this copy
 * ended, and what it left that the rules in force block, as the scan found it;
 * throws when a batch is refused for any other reason (D9, a failed
 * journal), an end can't be built or a newer generation started, so a copy
 * never serves with a hold or plan it could not end.
 */
export async function runLegacyPass(options: LegacyPassOptions): Promise<LegacyReport> {
  const { store, holds, now, binding, rules } = options;
  const stopIfSuperseded = options.stopIfSuperseded ?? ((): void => undefined);
  const ended: Record<EndReason, EndedCounts> = { legacy: NONE_ENDED, upstream_changed: NONE_ENDED };
  let unrecorded = 0;
  // Read once: no copy of an older generation can add a plan now, and one of this generation binds it as this copy does.
  const plans = new Map<string, PlanRecord>();
  for await (const [, entry] of store.scan('plan/', { fresh: true })) plans.set((entry.value as PlanRecord).id, entry.value as PlanRecord);
  /** One record: read it fresh, build its end if it is still one to end, commit; again on a conflict. */
  const end = async (key: string): Promise<void> => {
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      const found = await store.get<StoredItem>(key, { fresh: true });
      const at = now();
      const reason = found === undefined ? undefined : endReason(found.value, at, binding, plans);
      if (found === undefined || reason === undefined) return;
      const { kind, recorded, returns, ...parts } = await itemEnd({ store, holds, principalKeyId: holds.principalKey().active.id }, key, found.version, found.value, reason, at);
      const limits = await limitParts(store, returns);
      stopIfSuperseded();
      const result = await store.commit(withRecords({ expect: { ...parts.expect, ...limits.expect }, put: { ...parts.put, ...limits.put } }, parts));
      if (result.ok) {
        if (recorded) ended[reason] = { ...ended[reason], [kind]: ended[reason][kind] + 1 };
        else unrecorded += 1;
        return;
      }
      stopIfSuperseded();
      // Another copy (or an approver) changed one of the records meanwhile: read it again.
      if (!result.conflict.startsWith('version:')) throw new Error(`MCPack: couldn't end a hold or plan ${WHOSE[reason]} (${result.conflict}); start again.`);
    }
    throw new Error("MCPack: couldn't end a hold or plan from before this start: it kept changing; start again.");
  };
  const todo: string[] = [];
  let blocked = NONE_ENDED;
  let unsettleable = 0;
  /** An item the pass leaves, counted when the rules in force block it. */
  const count = (record: StoredItem, at: number, { policyHash, deadLetterRoles }: RulesInForce): void => {
    const kind = kindOf(record);
    // A plan that a watch copy approved is used by no enforcing copy, under its own rulebook neither.
    if (isOpen(record, at) && underAnotherRulebook(record, policyHash) && !('watch' in record)) blocked = { ...blocked, [kind]: blocked[kind] + 1 };
    // A dead letter as the operator's list has it: uncertain, with a retention, which isn't over.
    const letter = 'kind' in record && record.kind === 'call' && record.status === 'uncertain' && record.deadLetterUntil !== undefined && !deadLetterEnded(record, at);
    if (letter && deadLetterRoles(record.tool).length === 0) unsettleable += 1;
  };
  for (const prefix of ['hold/', 'plan/']) {
    for await (const [key, entry] of store.scan(prefix, { fresh: true })) {
      const record = entry.value as StoredItem;
      const at = now();
      if (endReason(record, at, binding, plans) !== undefined) todo.push(key);
      else if (rules !== undefined) count(record, at, rules);
    }
  }
  for (const key of todo) await end(key);
  stopIfSuperseded();
  const { legacy, upstream_changed: changed } = ended;
  return Object.freeze({ ...legacy, ...(changed === NONE_ENDED ? {} : { changed }), ...(unrecorded === 0 ? {} : { unrecorded }), ...(blocked === NONE_ENDED ? {} : { blocked }), ...(unsettleable === 0 ? {} : { unsettleable }) });
}

/** Whose item a refusal is about. */
const WHOSE: Readonly<Record<EndReason, string>> = Object.freeze({
  legacy: 'written before 21A',
  upstream_changed: 'made for another tool server or credential',
});
