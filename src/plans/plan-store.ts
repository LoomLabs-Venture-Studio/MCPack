/**
 * Plans: `declare_intent` and stage 6's plan lookup (ADR-003 §1, §3, §3a;
 * D-18-16, D-18-33, D-18-35).
 *
 * - A plan handle is `pln_` plus 192 random bits. Only its keyed hash under
 *   the content key is stored (`plan/<keyed digest>`); so is a hold ID's.
 * - The lookup computes the keyed hash and reads the store once for every
 *   handle, garbage, compacted or another principal's alike, and refuses all
 *   three with the same hint on the same path (PH-2).
 * - Caps per tool from the caller's role table, else `'*'` (D-18-33); a tool
 *   in neither, or a measured tool whose cap has no measure, is always
 *   plan-held. Missing limits take the cap's value, never shown on the wire
 *   (RT-08).
 * - No answer names a cap (D-18-41): a call over a limit the agent didn't request
 *   gets a check marked `generic`, so stage 6 answers the generic refusal, not
 *   the over-limits hint; a plan that asks for no expiry gets the fixed public
 *   {@link DEFAULT_PLAN_EXPIRES_SECONDS}, judged against the role's maximum
 *   like a requested one; a plan naming only tools that need no plan gates
 *   nothing, so its expiry isn't judged against any cap.
 * - A plan hold goes to the held tools' own `hold.approverRole`, else the
 *   role's `planApproverRole` override, else the top-level one. A plan whose
 *   held tools have different approver roles needs an approval from every
 *   distinct role (D-18-42): the hold record and its events list them all.
 *   The hold keeps what rule AR needs (the caller's tenant and keyed
 *   identifiers) and its statement digest; its stored request (the caller
 *   and the requester salt) is sealed under the request key (ADR-003 §5.3).
 * - Plans and plan holds name their principal and person only by keyed
 *   digests under the content key, never the raw `quotaKey` or `userKey`
 *   (ADR-001 §4.4; L-14).
 * - Targets are canonicalised by the tool's target rule before they are
 *   stored or compared; a composite target arrives as `string[]` and is
 *   stored as its canonical JSON array (D-18-35).
 *
 * @since v2.0 (Phase 18)
 */
import { randomBytes } from 'node:crypto';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { DEFAULT_APPROVER_RESOURCE, holdStatement, jsonDigest, statementDigestOf } from '../approvals/statement.js';
import { canonicalise } from '../canonical.js';
import { PERSISTED_LIMITS } from '../contracts.js';
import type { GateMode, Principal } from '../contracts.js';
import { DEFAULT_HASH_ALG, keyedDigest, verifyKeyedDigest } from '../crypto/digest.js';
import type { Digest, KeyedDigest } from '../crypto/digest.js';
import type { SealedBlob } from '../crypto/seal.js';
import { callerKeysOf, requestKeyOf } from '../holds/stored-keys.js';
import type { CallerKeys, HoldRefusal, RecordedDecision } from '../holds/hold-store.js';
import { runEngine } from '../engine/risk-engine.js';
import type { Limits, PlanContext, PlanRequest, PlanView, RiskEngine, RunEngineOptions } from '../engine/risk-engine.js';
import { ephemeralKeyRing } from '../keys/provider.js';
import { parseKeyedDigest } from '../journal/format.js';
import type { LoadedKeyRing } from '../keys/provider.js';
import type { EvidenceProfile } from '../evidence/profile.js';
import type { UpstreamBinding } from '../manifest/fingerprint.js';
import { onceFor } from '../pipeline/stages.js';
import type { CallMemo, PlanCheck, PlanLookup, PlanQuery } from '../pipeline/stages.js';
import { canonicaliseTarget, targetOfCall } from '../rulebook/target.js';
import type { NormalisedRulebook, NormalisedToolRule } from '../rulebook/types.js';
import { planApproverFor, planCapFor, underAnotherRulebook } from '../rulebook/validate.js';
import { isLost, notWritten } from '../session/over-time.js';
import { buildCallerEvidence, buildHoldEvent, commitDenied, committedBytesOf, fitRecord, recordBytesOf, takesEvidence, withRecords } from '../state/records.js';
import type { CallerEvidenceRecord, CommitBatch, EvidenceRecord, HoldEvent, StateStore } from '../state/store.js';
import {
  admit,
  DEFAULT_UNUSED_BURST,
  deploymentAtReset,
  EMPTY_DEPLOYMENT,
  EMPTY_USER,
  everyLimit,
  isUnusedBurst,
  limitsFor,
  mergeAdmission,
  pruneCarried,
  pruneDeployment,
  pruneUser,
  takeToken,
  USER_ADMISSION_PREFIX,
  userAtReset,
  WATCH_DEPLOYMENT_ADMISSION_KEY,
  WATCH_USER_ADMISSION_PREFIX,
  withMergedBalance,
  withoutMade,
} from './admission.js';
import type { DeploymentAdmission, ResetRange, UnusedBurstSetting, UserAdmission } from './admission.js';
import { createAdmissionLine } from './admission-line.js';
import type { AdmissionLine, AdmissionPlace } from './admission-line.js';
import { createDeclared, isAdmission } from './over-time.js';
import type { Declared } from './over-time.js';
import {
  approvedResult,
  MAX_PLAN_LIMIT,
  parsePlanRequest,
  planDenied,
  PLAN_HELD_TEXT,
  planResultToWire,
} from './declare.js';
import { clockUnavailable, unavailable } from '../pipeline/refusals.js';
import { commitUnresolved, neverWrittenRule, rejectionConflict } from '../evidence/buffer.js';
import { CARRIED_KEY } from '../journal/chain.js';
import { carriedIds } from '../journal/compaction.js';
import { retiredRing } from '../keys/provider.js';

/** Plan handle prefix (ADR-003 §1). */
export const PLAN_HANDLE_PREFIX = 'pln_';
/** Hold ID prefix. */
export const HOLD_ID_PREFIX = 'hold_';
/**
 * The expiry of a plan that asks for none: fixed and public, the same for
 * every role, so the reply's `expires_at` says nothing about a cap (D-18-41). Also the
 * maximum when no cap table gives one.
 */
export const DEFAULT_PLAN_EXPIRES_SECONDS = 3600;

const PLAN_LABEL = 'mcpack-plan-handle-v1';
/** The label of a hold ID's keyed digest: plan holds and call holds (18-10) share it. */
export const HOLD_LABEL = 'mcpack-hold-id-v1';
/** The label of a person's admission-record key: plans, plan holds and call holds share it. */
export const USER_LABEL = 'mcpack-user-key-v1';
const PRINCIPAL_LABEL = 'mcpack-principal-v1';
const ARGS_LABEL = 'mcpack-args-v1';
/** The deployment-wide admission record (plans, plan holds and call holds). */
export const DEPLOYMENT_ADMISSION_KEY = 'admission/deployment';
const DEPLOYMENT_KEY = DEPLOYMENT_ADMISSION_KEY;
/** Most used-plan keys kept for FU-12; the oldest is forgotten first. */
const MAX_USED_TRACKED = 100_000;

/**
 * A stored plan (ADR-004 `Plan`, per tool after G1). `principalKey` is the
 * keyed digest of the quota key ({@link principalDigest}); `userKey` that of
 * the person key ({@link personDigest}).
 *
 * @since v2.0 (Phase 18)
 */
export interface PlanRecord {
  /** 2 from 21A: judged with the engine's hold counted beside the caps' (a `v: 1` plan may have dropped it). */
  readonly v: 1 | 2;
  readonly id: string;
  readonly principalKey: KeyedDigest;
  readonly userKey: KeyedDigest;
  readonly role: string | null;
  readonly tools: readonly string[];
  readonly limits: Readonly<Record<string, Required<Limits>>>;
  /** Per tool, which limits the agent requested; the others came from a cap or the default (D-18-41). */
  readonly requested: Readonly<Record<string, RequestedLimits>>;
  readonly used: Readonly<Record<string, Required<Limits>>>;
  readonly targets: Readonly<Record<string, readonly string[]>>;
  readonly status: 'pending' | 'approved' | 'closed';
  readonly policyHash: Digest;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly goal: string;
  readonly holdKey?: string;
  /** The tool servers of its `tools` (21B draft §5.5; `UpstreamBinding`): null for own tools alone and in build and wrap mode, absent on a plan an earlier development build wrote. It never leaves the journal. */
  readonly binding?: KeyedDigest | null;
  /**
   * Written by a watch copy only (21A-19; contracts draft 2.3): what enforce mode would have done with the request,
   * `'deny'` or `'hold'`, or null for a plan it would have approved. A watch copy's stage 6 reads it; an enforce copy
   * refuses the plan (`plan.watch_only`).
   */
  readonly watch?: { readonly wouldBe: 'deny' | 'hold' | null };
}

/**
 * Which of a tool's plan limits the agent requested. For a tool without a
 * measure, the measure limit is the calls limit, so it shares `calls`.
 *
 * @since v2.0 (Phase 18)
 */
export interface RequestedLimits {
  readonly calls: boolean;
  readonly measure: boolean;
}

/**
 * A stored plan hold. `pending` until every role in `approverRoles` has
 * approved (then `approved`, and the plan with it) or any of them denies
 * (`denied`, the plan closed), D-18-42; `expired` when an approval comes after
 * the plan's own expiry (L-13).
 *
 * @since v2.0 (Phase 18)
 */
export interface PlanHoldRecord {
  /** 2 from 21A, as {@link PlanRecord}. */
  readonly v: 1 | 2;
  readonly kind: 'plan';
  readonly status: 'pending' | 'approved' | 'denied' | 'expired';
  readonly planKey: string;
  readonly planId: string;
  /** Keyed digests, as on the plan. */
  readonly principalKey: KeyedDigest;
  readonly userKey: KeyedDigest;
  /** The caller's role when the plan was declared, null for none: the `role` of every evidence record about the hold (board Q6a; 19-05). */
  readonly callerRole: string | null;
  /** Always `declare_intent`: what a plan hold's statement and evidence name. */
  readonly tool: 'declare_intent';
  /** The keyed hash of the canonical plan request (the statement's `contentHash`). */
  readonly contentHash: KeyedDigest;
  readonly policyHash: Digest;
  /** The first held tool's approver role; `approverRoles` lists every distinct one, in request order. */
  readonly approverRole: string;
  readonly approverRoles: readonly string[];
  /** The caller's canonical tenant, as verified (rule AR rule 2). */
  readonly tenant?: string;
  /** Keyed digests of the caller's identifiers (rule AR rule 4). */
  readonly callerKeys: CallerKeys;
  /** The digest of the hold's statement, persisted at creation. */
  readonly statementDigest: Digest;
  /** One per role that has decided, in decision order (D-18-42). */
  readonly decisions: readonly RecordedDecision[];
  readonly createdAt: number;
  readonly expiresAt: number;
  /** Until when it counts toward the pending-hold limit (at least 15 minutes). */
  readonly countsUntil: number;
  readonly planScope: {
    readonly tools: readonly string[];
    readonly limits: Readonly<Record<string, Required<Limits>>>;
    readonly targets: Readonly<Record<string, readonly string[]>>;
    readonly expiresAt: number;
  };
  readonly finishedAt?: number;
  /**
   * Once it is final: until when it answers `already_decided`; then the hold
   * sweep deletes it, its sealed request and every grant (`planHoldFinalTimes`
   * in the hold store).
   */
  readonly tombstoneUntil?: number;
  /**
   * The hold ID, sealed under the request key like a call hold's (associated
   * data names the hold key), so the hold sweep can name an expiring hold in
   * its evidence and event. Absent only from a plan store built without
   * sealing (unit tests).
   */
  readonly sealedId?: SealedBlob;
  /** As {@link PlanRecord.binding}. */
  readonly binding?: KeyedDigest | null;
  /** Why it is `expired`, when a changed tool server ended it (21B draft §5.5). */
  readonly refusal?: HoldRefusal;
}

/**
 * A plan hold's sealed request (ADR-003 §5.3): only the caller as verified,
 * the caller's role and the requester digest with its salt.
 *
 * @since v2.0 (Phase 18)
 */
export interface PlanHoldRequest {
  readonly v: 1;
  readonly principal: Principal;
  readonly role: string | null;
  readonly requesterSalt: string;
  readonly requesterDigest: Digest;
}

/**
 * A hold event of a plan hold: every role that must approve rides along
 * (D-18-42; ADR-004 `HoldEvent` change log).
 *
 * @since v2.0 (Phase 18)
 */
export type PlanHoldEvent = HoldEvent & { readonly approverRoles: readonly string[] };

/**
 * A plan hold's event: the ADR-004 event plus `approverRoles`.
 *
 * @since v2.0 (Phase 18)
 */
export function planHoldEvent(input: Omit<HoldEvent, 'v' | 'seq' | 'kind'>, approverRoles: readonly string[]): PlanHoldEvent {
  return Object.freeze({ ...buildHoldEvent({ ...input, kind: 'plan' }), approverRoles: Object.freeze([...approverRoles]) });
}

/**
 * Plan-store counters for metrics: above-cap refusals (`plan.above_cap_limit`)
 * and unused bursts (`plan.unused_burst`, FU-12), plus every admission refusal
 * by rule.
 *
 * @since v2.0 (Phase 18)
 */
export interface PlanMetrics {
  readonly refusals: Readonly<Record<string, number>>;
  readonly unusedBursts: number;
  readonly plansApproved: number;
  readonly plansHeld: number;
  /** Watch mode (21A-20): plans approved that enforce mode would have denied, and would have held; also counted in `plansApproved`. */
  readonly plansWouldDeny: number;
  readonly plansWouldHold: number;
  /**
   * Of `refusals.record_too_large`, the plans refused for the plan's own
   * record (a decision-time refusal, 20-RV-5); the others were refused for
   * their hold's records (hold time, 20-RV-2).
   */
  readonly recordTooLargeAtDecision: number;
}

/**
 * What the plan store is built from, once per gate.
 *
 * @since v2.0 (Phase 18)
 */
export interface PlanStoreOptions {
  readonly store: StateStore;
  /** The content key ring; read on every use, so it may arrive after startup loads the keys. */
  contentKey(): LoadedKeyRing;
  /**
   * The principal key ring (board Q6b; 19-FORMAT-DRAFT §4), which keys the
   * caller's pseudonym on plans and plan records; read on every use.
   * Default: a random per-store key (tests).
   */
  principalKey?(): LoadedKeyRing;
  /** What evidence records may disclose (19-05); default `'facts'`. Under `'raw'`, plan records carry the plan request. */
  readonly evidenceProfile?: EvidenceProfile | undefined;
  readonly rulebook: NormalisedRulebook | undefined;
  readonly policyHash: Digest;
  /** `PlanContext.mode`: the gate's mode (21A-09a). */
  readonly mode: GateMode;
  readonly riskEngine?: RiskEngine | undefined;
  /** How the configured engine runs: the configured role names its hold may name (20-05a). Default none given. */
  readonly engineOptions?: RunEngineOptions | undefined;
  /** Whether the role sees the tool (the gate's stage-2 check), and the startup name snapshot. */
  isVisible(tool: string, role: string | undefined): boolean;
  readonly toolNames: ReadonlySet<string>;
  readonly unusedBurst?: UnusedBurstSetting | undefined;
  /** True in a gate without a sweep: each `declare_intent` then lets go of plans and admission records that have ended ({@link createDeclared}). */
  readonly unswept?: boolean;
  /** The turns at the admission records, which hold admission takes too ({@link createAdmissionLine}). Default: a line of its own. */
  readonly line?: AdmissionLine | undefined;
  /** This copy's upstreams: every new plan and plan hold is bound to those of its tools, and stage 6 compares a plan with them (21B draft §5.5), read on every use. Default none (`null`). */
  binding?(): UpstreamBinding;
  /** Gate time; default `Date.now`. */
  now?(): number;
  /**
   * The gate clock's alarm (D-18-51): true while the system clock is more
   * than 5 s behind the gate's time, as of the last {@link now}; the gate
   * counts each true answer as a refusal. `declare_intent` is then refused
   * with `CLOCK_UNAVAILABLE`. Default: never.
   */
  clockRefuses?(): boolean;
  /**
   * The journal's question (draft 2.3 row 0, 2.7), asked before anything is read, as a call asks it: the rule under
   * which the journal can't take a decision now (D9's cause, or a newer generation), or undefined. The gate passes
   * `PipelineHooks.journal`. Default: never.
   */
  journalRefuses?(): { readonly rule: string } | undefined;
  /**
   * Plan holds (18-11): the approver API's resource, which statements name
   * (default {@link DEFAULT_APPROVER_RESOURCE}), and the sealing of a plan
   * hold's stored request. Without `sealRequest` (unit tests), the requester
   * salt is not kept.
   */
  readonly holds?: {
    readonly resource?: string;
    sealRequest(holdId: string, contentHash: string, plaintext: Uint8Array): Promise<SealedBlob>;
  };
}

/** @since v2.0 (Phase 18) */
export interface PlanStore extends PlanLookup {
  /** Stage 6's checks; a failure over a cap-derived limit carries `generic: true` (D-18-41). */
  check(query: PlanQuery): Promise<PlanCheck>;
  declare(input: {
    readonly decisionId: string;
    readonly principal: Principal;
    readonly role: string | undefined;
    readonly args: unknown;
  }): Promise<CallToolResult>;
  metrics(): PlanMetrics;
}

const utf8 = (text: string): Uint8Array => Buffer.from(text, 'utf8');
const UNLIMITED = MAX_PLAN_LIMIT;

/** Mint a random handle or ID: prefix plus 192 bits in base64url. */
function mint(prefix: string): string {
  return `${prefix}${randomBytes(24).toString('base64url')}`;
}

/** Every tool of a plan with nothing used. */
function zeroUsed(record: PlanRecord): Readonly<Record<string, Required<Limits>>> {
  const used: Record<string, Required<Limits>> = {};
  for (const tool of record.tools) used[tool] = Object.freeze({ calls: 0, measure: 0 });
  return Object.freeze(used);
}

/** The view of a stored plan an engine and the reservation see. */
function viewOf(record: PlanRecord, alone = false): PlanView {
  return Object.freeze({
    id: record.id,
    tools: record.tools,
    limits: record.limits,
    // A watch copy charges nothing (21A-17b): the stored usage is taken as zero.
    used: alone ? zeroUsed(record) : record.used,
    targets: record.targets,
    expiresAt: record.expiresAt,
  });
}

/**
 * The store key of a plan: its handle's keyed digest under the content key.
 * Shared with the reservation (18-09). With the call's memo, computed once
 * per call (P1-3).
 *
 * @since v2.0 (Phase 18)
 */
export function planKeyOf(ring: LoadedKeyRing, handle: string, memo?: CallMemo): string {
  // Once per call through the call's memo (P1-3); never kept across calls.
  return onceFor(memo, ring, `plan-key\n${handle}`, () => `plan/${keyedDigest(ring, PLAN_LABEL, utf8(handle))}`);
}

/**
 * The store key of a hold, plan or call: its ID's keyed digest under the
 * content key. Shared with 18-10's call holds.
 *
 * @since v2.0 (Phase 18)
 */
export function holdKeyOf(ring: LoadedKeyRing, holdId: string): string {
  return `hold/${keyedDigest(ring, HOLD_LABEL, utf8(holdId))}`;
}

/**
 * The store key of a person's admission record (keyed by `userKey`), shared
 * by plans, plan holds and call holds.
 *
 * @since v2.0 (Phase 18)
 */
export function userAdmissionKeyOf(ring: LoadedKeyRing, userKey: string, prefix: string = USER_ADMISSION_PREFIX): string {
  return admissionKeyOfPerson(personDigest(ring, userKey), prefix);
}

/**
 * A person's admission counters the switch carried under retired content keys
 * (19-15; board Q5 (a)): read only, never written. `prefix` is the record's
 * family, `admission/user/` or watch's `admission/watch/user/` (21A-18).
 *
 * @since v2.0 (Phase 19)
 */
export async function carriedAdmission(
  store: Pick<StateStore, 'get'>,
  ring: LoadedKeyRing,
  userKey: string,
  prefix: string = USER_ADMISSION_PREFIX,
): Promise<UserAdmission[]> {
  if (ring.retired.length === 0) return [];
  const carried = carriedIds((await store.get(CARRIED_KEY))?.value);
  const out: UserAdmission[] = [];
  for (const retired of ring.retired) {
    const key = userAdmissionKeyOf(retiredRing(ring, retired.id)!, userKey, prefix);
    if (!carried.has(key)) continue;
    const found = await store.get<UserAdmission>(key, { fresh: true });
    if (found !== undefined) out.push(found.value);
  }
  return out;
}

/**
 * The same key from the person's keyed digest, as plans and holds store it,
 * so an approval can release a hold from the count (D-18-49) without the raw
 * person key.
 *
 * @since v2.0 (Phase 18)
 */
export function admissionKeyOfPerson(person: KeyedDigest, prefix: string = USER_ADMISSION_PREFIX): string {
  return `${prefix}${person}`;
}

/**
 * A clock reset's plan expiry (19-14; FU-07; board Q8 (a)), run before the
 * reset by the copy that processes it. Plans expire when they are read
 * (`now >= expiresAt`), with no record of their own, so a plan that had
 * expired at the old high-water mark `mark` would come back to life once the
 * gate's time drops to `to`, unless the sweep has closed it already
 * (`sweepPlans`). Every plan (not closed) whose `expiresAt` is in
 * (`to`, `mark`] gets `expiresAt: to`, so it stays expired; the gate's time
 * after the reset is never below `to`. What counts toward people's limits on
 * plans and holds moves with it ({@link userAtReset},
 * {@link deploymentAtReset}): what is open is counted as it was at the mark,
 * and nobody waits for the real clock to get to the jump's time. Each write
 * expects the version read; one that is lost is left: only another copy that
 * performs the same reset can have changed the record, and it moved the same
 * times to the same `to`. Resolves with the plans changed.
 *
 * @throws When a write ends in any other way: the plan would be usable again
 *   after the reset, so the start stops, and the next one goes on.
 *
 * @since v2.0 (Phase 19)
 */
export async function expirePlansAtReset(store: StateStore, ring: LoadedKeyRing, range: ResetRange): Promise<number> {
  const { mark, to } = range;
  const inRange = (at: unknown): at is number => typeof at === 'number' && at > to && at <= mark;
  const writes: [string, number, unknown][] = [];
  for await (const [key, entry] of store.scan('plan/')) {
    const plan = entry.value as Partial<PlanRecord>;
    if (plan.status !== 'closed' && inRange(plan.expiresAt)) writes.push([key, entry.version, { ...plan, expiresAt: to }]);
  }
  const plans = writes.length;
  // A record under a retired content key that the key change didn't carry counts for nobody, and the journal takes no change
  // of it, only its deletion (19-15).
  const carried = carriedIds((await store.get(CARRIED_KEY))?.value);
  // A watch copy's records too (21A-19), which it counts under its own keys.
  for (const [prefix, total] of [[USER_ADMISSION_PREFIX, DEPLOYMENT_KEY], [WATCH_USER_ADMISSION_PREFIX, WATCH_DEPLOYMENT_ADMISSION_KEY]] as const) {
    const active = `${prefix}hmac-${DEFAULT_HASH_ALG}:${ring.active.id}:`;
    const people: UserAdmission[] = [];
    for await (const [key, { value: user, version }] of store.scan(prefix)) {
      if (!isAdmission(user) || !(key.startsWith(active) || carried.has(key))) continue;
      people.push(user);
      const moved = userAtReset(user, range);
      // A record the journal would refuse for its size would stop this start and every later one.
      if (moved !== user) writes.push([key, version, recordBytesOf(key, moved) > PERSISTED_LIMITS.recordBytes ? withoutMade(moved) : moved]);
    }
    const counted = await store.get<DeploymentAdmission>(total);
    const left = counted === undefined ? undefined : deploymentAtReset(counted.value, people, mark);
    if (counted !== undefined && left !== counted.value) writes.push([total, counted.version, left]);
  }
  let changed = 0;
  for (const [index, [key, version, value]] of writes.entries()) {
    const committed = await store.commit({ expect: { [key]: version }, put: { [key]: value } });
    if (!committed.ok && !isLost(committed.conflict)) throw new Error(notWritten('a plan or a count of plans', committed.conflict));
    if (committed.ok && index < plans) changed += 1;
  }
  return changed;
}

/**
 * The keyed digest of a person key (`userKey`) that plans and plan holds
 * store instead of the key.
 *
 * @since v2.0 (Phase 18)
 */
export function personDigest(ring: LoadedKeyRing, userKey: string): KeyedDigest {
  return keyedDigest(ring, USER_LABEL, utf8(userKey));
}

/** Most principal digests kept across calls (P1-3); the least recently used goes first. */
export const PRINCIPAL_DIGESTS_KEPT = 4096;

/**
 * Principal digests by the principal key's check value and ID and the quota
 * key: the only keyed digests kept across calls (P1-3). One principal's
 * digest is the same on every call under one key, and each of its calls
 * needs it for the plan check and every evidence record. Bounded, least
 * recently used first out; in memory only.
 */
const principalDigests = new Map<string, KeyedDigest>();

/**
 * The keyed digest of a principal's `quotaKey` that evidence records carry,
 * under the principal key (board Q6b; 19-FORMAT-DRAFT §4): pass the
 * principal ring. Plans and holds store the same digest, so a check compares
 * it under the same ring. Kept across calls in a bounded cache
 * ({@link PRINCIPAL_DIGESTS_KEPT}).
 *
 * @since v2.0 (Phase 18)
 */
export function principalDigest(ring: LoadedKeyRing, principal: Pick<Principal, 'quotaKey'>): KeyedDigest {
  const { id, checkValue } = ring.active;
  // The check value and ID name the key (the digest names its ID); the quota key comes last, so the entry is unambiguous.
  const entry = `${checkValue}\n${id}\n${principal.quotaKey}`;
  let digest = principalDigests.get(entry);
  if (digest !== undefined) {
    principalDigests.delete(entry);
  } else {
    digest = keyedDigest(ring, PRINCIPAL_LABEL, utf8(principal.quotaKey));
    if (principalDigests.size >= PRINCIPAL_DIGESTS_KEPT) principalDigests.delete(principalDigests.keys().next().value!);
  }
  principalDigests.set(entry, digest);
  return digest;
}

/**
 * Whether a stored pseudonym (a plan's or hold's `principalKey`) names
 * `principal` (19-15): equal to its digest under the active principal key,
 * or, after a principal-key switch, verified under the retired key it names
 * (board Q6b; ADR-004 decision 9: a principal-key change closes nothing).
 *
 * @since v2.0 (Phase 19)
 */
export function samePrincipal(ring: LoadedKeyRing, principal: Principal, stored: string): boolean {
  if (stored === principalDigest(ring, principal)) return true;
  return ring.retired.length > 0 && verifyKeyedDigest(ring, PRINCIPAL_LABEL, utf8(principal.quotaKey), stored);
}

/**
 * Every pseudonym a stored hold of `principal` can have: under the active principal key, and under each retired one still
 * loaded. All are made for every question, whatever hold is asked about, so the time taken says nothing about it.
 *
 * @since v2.0 (Phase 22)
 */
export function pseudonymsOf(ring: LoadedKeyRing, principal: Pick<Principal, 'quotaKey'>): ReadonlySet<string> {
  return new Set([ring.active, ...ring.retired].map((active) => principalDigest({ ...ring, active }, principal)));
}

const REPLACED_LABEL = 'mcpack-replaced-pseudonym-v1';

/**
 * How a record names the caller of a stored hold (docs/contracts.md §9.2), and the record's rules. The pseudonym stored
 * with the hold, while its key is the active one. Else the key was changed when the hold's request was gone or unreadable,
 * so nothing says who that was: the digest of the stored pseudonym under the active key, which names nobody else, and
 * `caller.pseudonym_replaced` as the second rule: a record keeps its first 16, and its first 4 when it is too large, so
 * neither cut can take it and leave the digest unexplained. A ring whose active key has no bytes (a key that isn't loaded; the startup
 * switch) makes no digest: the stored one is given back, and the journal refuses it.
 *
 * @since v2.0 (Phase 22)
 */
export function recordedCaller(ring: LoadedKeyRing, stored: KeyedDigest, rules: readonly string[]): { readonly principalKey: KeyedDigest; readonly rulesFired: readonly string[] } {
  if (parseKeyedDigest(stored)?.keyId === ring.active.id || ring.active.key.length === 0) return { principalKey: stored, rulesFired: rules };
  return { principalKey: keyedDigest(ring, REPLACED_LABEL, utf8(stored)), rulesFired: [...rules.slice(0, 1), 'caller.pseudonym_replaced', ...rules.slice(1)] };
}

/** What a declare decides before admission. */
type Draft =
  | { readonly ok: false; readonly rule: string }
  | {
      readonly ok: true;
      readonly limits: Record<string, Required<Limits>>;
      readonly requested: Record<string, RequestedLimits>;
      readonly targets: Record<string, readonly string[]>;
      readonly expiresAt: number;
      /** The approver roles of the held tools; empty when within the caps. */
      readonly approvers: readonly string[];
      readonly held: boolean;
      readonly rulesFired: readonly string[];
      /** Watch only: a sensitive tool was named without targets (enforce refuses at once). */
      readonly sensitiveMissing: boolean;
      readonly noLimit: boolean;
    };

/**
 * Build the plan store.
 *
 * @since v2.0 (Phase 18)
 */
export function createPlanStore(opts: PlanStoreOptions): PlanStore {
  const { store, rulebook } = opts;
  // A role-only deployment's store takes no evidence (D-19-04): build none.
  const recording = takesEvidence(store);
  const policy = opts.policyHash;
  const mode = opts.mode;
  // A watch copy's plans are judged and counted under its own admission keys (21A-19; A-16): they bound what watch stores
  // and never take enforce's capacity.
  const watching = mode === 'watch';
  const userPrefix = watching ? WATCH_USER_ADMISSION_PREFIX : USER_ADMISSION_PREFIX;
  const deploymentKey = watching ? WATCH_DEPLOYMENT_ADMISSION_KEY : DEPLOYMENT_KEY;
  const burst = opts.unusedBurst ?? DEFAULT_UNUSED_BURST;
  const line = opts.line ?? createAdmissionLine();
  const declared = opts.unswept === true ? createDeclared(store, { limits: everyLimit(rulebook), burst }) : undefined;
  let ownPrincipalRing: LoadedKeyRing | undefined;
  const principalRing = (): LoadedKeyRing => opts.principalKey?.() ?? (ownPrincipalRing ??= ephemeralKeyRing());
  const rawProfile = opts.evidenceProfile === 'raw';
  const clock = opts.now ?? ((): number => Date.now());
  /** Plan keys that passed a lookup at least once (FU-12); process-local, bounded. */
  const usedPlans = new Set<string>();
  const markUsed = (key: string): void => {
    if (usedPlans.has(key)) return;
    if (usedPlans.size >= MAX_USED_TRACKED) usedPlans.delete(usedPlans.values().next().value as string);
    usedPlans.add(key);
  };
  /** Whether an expired plan was used. Read inside the compare-and-set loop, so it forgets nothing. */
  const wasUsed = (key: string): boolean => usedPlans.has(key);
  /**
   * Forget the used-plan marks of the plans a committed batch pruned from the
   * person's record: they are never asked again. Only after the commit, so a
   * retried batch still sees them (R1-B-11).
   */
  const forgetPruned = (before: UserAdmission | undefined, now: number): void => {
    for (const entry of before?.open ?? []) if (entry.expiresAt <= now) usedPlans.delete(entry.key);
  };
  const refusals: Record<string, number> = {};
  let unusedBursts = 0;
  let plansApproved = 0;
  let plansHeld = 0;
  let plansWouldDeny = 0;
  let plansWouldHold = 0;
  /** Plans refused `record_too_large` for the plan's own record (20-RV-5); the rest of the rule's refusals are its hold's. */
  let planRecordTooLarge = 0;

  const ruleOf = (tool: string): NormalisedToolRule | undefined =>
    rulebook !== undefined && Object.hasOwn(rulebook.tools, tool) ? rulebook.tools[tool] : undefined;


  // ─── Stage 6 (checks 1 to 5) ─────────────────────────────────────────────────

  /**
   * A closed plan of the caller's that hasn't expired: an approver denied it, or a start ended it. The agent is told only
   * once that is on disk: a denial that is only queued, or that another copy hasn't flushed, can still be lost, and
   * another approver may then approve the plan.
   */
  const closedCheck = async (key: string): Promise<PlanCheck> => {
    const onDisk = await store.get<PlanRecord>(key, { onDisk: true }).then((entry) => entry?.value.status ?? 'closed', () => undefined);
    if (onDisk === 'closed') return { ok: false, hint: 'invalid', rule: 'plan.other_principal_or_closed' };
    if (onDisk === 'pending') return { ok: false, hint: 'pending', rule: 'plan.pending' };
    return { ok: false, hint: 'invalid', rule: 'journal.durable_timeout', generic: true };
  };

  const check = async (query: PlanQuery): Promise<PlanCheck> => {
    // One path for every handle: the keyed hashes and one read, whatever the
    // handle looks like; "not found" and "another principal's" refuse alike.
    const ring = opts.contentKey();
    const key = planKeyOf(ring, query.handle, query.memo);
    const found = await store.get<PlanRecord>(key);
    const record = found?.value;
    if (record === undefined || !samePrincipal(principalRing(), query.principal, record.principalKey)) {
      return { ok: false, hint: 'invalid', rule: record === undefined ? 'plan.unknown' : 'plan.other_principal_or_closed' };
    }
    // The sweep closes a plan once it has expired, maybe while this call was under way, so the time is read again: such a
    // plan still answers as an expired one, until a compaction drops it.
    const closed = record.status === 'closed';
    if (closed && Math.max(query.now, clock()) < record.expiresAt) return closedCheck(key);
    // A watch copy reads the disposition it stored (21A-19; contracts draft 2.3): a plan enforce would have denied is a plan
    // enforce would not have, and one it would have held is still waiting for an approver.
    if (watching && record.watch?.wouldBe === 'deny') return { ok: false, hint: 'invalid', rule: 'plan.unknown' };
    if (record.status === 'pending' || (watching && record.watch?.wouldBe === 'hold')) return { ok: false, hint: 'pending', rule: 'plan.pending' };
    if (closed || query.now >= record.expiresAt) return { ok: false, hint: 'expired', rule: 'plan.expired' };
    if (underAnotherRulebook(record, query.policyHash)) return { ok: false, hint: 'expired', rule: 'plan.policy_changed' };
    // Plans outlive generations and bind only to the policy hash, which the mode doesn't change: an enforce copy never
    // accepts a plan a watch copy approved, which no person did (21A-19, G21A-6). The agent declares again.
    if (!watching && record.watch !== undefined) return { ok: false, hint: 'expired', rule: 'plan.watch_only' };
    // A plan written before 21A that the first start's pass missed (contracts draft 4, A-26): refused as an expired one.
    if (record.v === 1) return { ok: false, hint: 'expired', rule: 'plan.legacy' };
    // The second lock behind the startup pass (21B draft §5.5): a plan for another tool server or credential is never used.
    if ((opts.binding?.().compare(record) ?? 'same') !== 'same') return { ok: false, hint: 'expired', rule: 'plan.upstream_changed' };
    if (!record.tools.includes(query.tool)) return { ok: false, hint: 'not_in_plan', rule: 'plan.tool_not_in_plan' };
    const named = Object.hasOwn(record.targets, query.tool) ? record.targets[query.tool] : undefined;
    const rule = ruleOf(query.tool);
    if (named !== undefined && rule?.target !== undefined) {
      const target = targetOfCall(rule.target, query.args);
      if (!target.ok || !target.keys.every((k) => named.includes(k))) {
        return { ok: false, hint: 'not_in_plan', rule: 'plan.target_not_in_plan' };
      }
    }
    const limit = record.limits[query.tool]!;
    const used = query.alone === true ? { calls: 0, measure: 0 } : record.used[query.tool]!;
    const overCalls = used.calls + 1 > limit.calls;
    const overMeasure = used.measure + query.measure > limit.measure;
    if (overCalls || overMeasure) {
      // A limit the agent didn't request came from a cap: the hint would reveal it (D-18-41).
      const asked = record.requested[query.tool];
      if ((overCalls && asked?.calls !== true) || (overMeasure && asked?.measure !== true)) {
        return { ok: false, hint: 'over_limits', rule: 'plan.over_cap_limit', generic: true };
      }
      return { ok: false, hint: 'over_limits', rule: 'plan.over_limits' };
    }
    markUsed(key);
    return { ok: true, plan: viewOf(record, query.alone === true) };
  };

  // ─── declare_intent ──────────────────────────────────────────────────────────

  /** The plan a request asks for, or the rule that denies it. */
  const draft = (request: PlanRequest, role: string | undefined, now: number): Draft => {
    // In watch the loop runs over every tool: a sensitive tool without targets is a would-be denial, not a way out, so a
    // later tool's refusing check still decides (contracts draft 2.3 row 3).
    let sensitiveMissing = false;
    let noLimit = false;
    const limits: Record<string, Required<Limits>> = {};
    const requested: Record<string, RequestedLimits> = {};
    const targets: Record<string, readonly string[]> = {};
    const approvers: string[] = [];
    let held = false;
    const fired: string[] = [];
    const table =
      rulebook === undefined
        ? undefined
        : role !== undefined && Object.hasOwn(rulebook.planCaps, role)
          ? rulebook.planCaps[role]
          : rulebook.planCaps['*'];
    const maxExpires = table?.maxExpiresInSeconds ?? DEFAULT_PLAN_EXPIRES_SECONDS;
    // An omitted expiry is the fixed public default, judged like a requested one (D-18-41).
    const expiresIn = request.expires_in_seconds ?? DEFAULT_PLAN_EXPIRES_SECONDS;
    const expiryAbove = expiresIn > maxExpires;

    for (const tool of request.tools) {
      // Named tools must exist, be visible and not forbidden (TM-19).
      if (!opts.toolNames.has(tool) || !opts.isVisible(tool, role)) return { ok: false, rule: 'plan.tool_not_visible' };
      const rule = ruleOf(tool);
      if (rule !== undefined && role !== undefined && rule.forbiddenFor.includes(role)) {
        return { ok: false, rule: 'plan.tool_forbidden' };
      }
      const asked = request.limits !== undefined && Object.hasOwn(request.limits, tool) ? request.limits[tool]! : {};
      if (asked.max_measure !== undefined && rule?.measure === undefined) return { ok: false, rule: 'plan.no_measure' };

      // Targets, canonicalised by the tool's rule.
      const wanted = request.targets !== undefined && Object.hasOwn(request.targets, tool) ? request.targets[tool]! : undefined;
      if (wanted !== undefined) {
        const target = rule?.target;
        if (target === undefined) return { ok: false, rule: 'plan.no_target' };
        const composite = Array.isArray(target.arg);
        const single = { ...target, each: false };
        const keys: string[] = [];
        for (const value of wanted) {
          if (Array.isArray(value) !== composite) return { ok: false, rule: 'plan.target_shape' };
          const result = canonicaliseTarget(composite ? target : single, value);
          if (!result.ok) return { ok: false, rule: 'plan.target_pattern' };
          for (const k of result.keys) if (!keys.includes(k)) keys.push(k);
        }
        targets[tool] = Object.freeze(keys);
      } else if (rule?.target?.sensitive === true) {
        if (!watching) return { ok: false, rule: 'plan.sensitive_without_targets' };
        sensitiveMissing = true;
      }

      // Caps: only a tool that needs a plan has any.
      const cap = rule?.needsPlan === true && rulebook !== undefined ? planCapFor(rulebook, role, tool) : undefined;
      const calls = asked.max_calls ?? cap?.calls ?? UNLIMITED;
      const measure = rule?.measure === undefined ? calls : (asked.max_measure ?? cap?.measure ?? UNLIMITED);
      limits[tool] = Object.freeze({ calls, measure });
      const askedCalls = asked.max_calls !== undefined;
      requested[tool] = Object.freeze({
        calls: askedCalls,
        measure: rule?.measure === undefined ? askedCalls : asked.max_measure !== undefined,
      });
      if (rule?.needsPlan !== true) continue;
      // No cap for the role and no number of calls in the request: approving it would set no limit (plan.no_limit).
      if (cap === undefined && !askedCalls) noLimit = true;
      // A measured tool whose cap has no measure has no limit to approve by rule: always held (ADR-003 §3).
      const noMeasureCap = rule.measure !== undefined && cap !== undefined && cap.measure === undefined;
      const above =
        expiryAbove ||
        cap === undefined ||
        noMeasureCap ||
        calls > cap.calls ||
        (rule.measure !== undefined && cap.measure !== undefined && measure > cap.measure);
      if (above) {
        held = true;
        fired.push(cap === undefined ? 'plan.no_cap' : noMeasureCap ? 'plan.no_measure_cap' : 'plan.above_cap');
        const approver = rule.hold?.approverRole ?? planApproverFor(rulebook!, role);
        if (!approvers.includes(approver)) approvers.push(approver);
      }
    }
    // After the loop, so every rule that refuses inside it decides first. Watch goes on, and records it as would-be.
    if (noLimit && !watching) return { ok: false, rule: 'plan.no_limit' };
    // A plan naming no tool that needs one gates nothing: its expiry is not
    // judged against a cap, so its answer is the same whatever the caps (D-18-41).
    return { ok: true, limits, requested, targets, expiresAt: now + expiresIn * 1000, approvers, held, rulesFired: fired, sensitiveMissing, noLimit };
  };


  const evidence = (
    input: {
      readonly decisionId: string;
      readonly principal: Principal;
      readonly role: string | undefined;
      readonly now: number;
      readonly outcome: 'allow' | 'deny' | 'hold';
      readonly rulesFired: readonly string[];
      readonly argHash: KeyedDigest | null;
      /** The plan request's canonical JSON, for the `raw` profile. */
      readonly canonical: string | null;
      readonly planId?: string;
      readonly holdId?: string;
      readonly phase?: string;
      /**
       * Watch only, the record of an approved declaration (draft 2.2, 2.3): what enforce would have done with it, if it
       * would not have approved it. Its presence also marks the record `cumulativeSkipped: ['plan_admission']`.
       */
      readonly watchPlan?: { readonly wouldBe: CallerEvidenceRecord['wouldBe'] };
    },
  ): CallerEvidenceRecord =>
    buildCallerEvidence({
      ts: input.now,
      phase: 'plan',
      decisionId: input.phase === undefined ? input.decisionId : `${input.decisionId}.${input.phase}`,
      principalKey: principalDigest(principalRing(), input.principal),
      role: input.role ?? null,
      tool: 'declare_intent',
      argHash: input.argHash,
      ...(rawProfile && input.canonical !== null ? { args: JSON.parse(input.canonical) as unknown } : {}),
      outcome: input.outcome,
      rulesFired: [...input.rulesFired],
      planId: input.planId ?? null,
      holdId: input.holdId ?? null,
      policyHash: policy,
      facts: null,
      ...(input.watchPlan?.wouldBe === undefined ? {} : { wouldBe: input.watchPlan.wouldBe }),
      // A watch plan is admitted by watch's own records, which don't predict enforce's (draft 2.3 row 7).
      ...(input.watchPlan === undefined ? {} : { cumulativeSkipped: ['plan_admission'] as const }),
    });

  /**
   * Record a denial: it takes a creation-rate token from the person's record
   * while one is left, so refusals use up the rate too (R1-B-15), and writes
   * its evidence record every time, in the same batch (board Q2 (a), which
   * replaces R1-B-15's limit on recording; 19-05). When it gets no turn at the
   * records ({@link createAdmissionLine}), only the evidence record is written.
   * Best effort: the answer is the same either way.
   */
  const deny = async (
    ring: LoadedKeyRing,
    base: { decisionId: string; principal: Principal; role: string | undefined; now: number; argHash: KeyedDigest | null; canonical: string | null; place: AdmissionPlace },
    rule: string,
    also: readonly string[] = [],
  ): Promise<CallToolResult> => {
    refusals[rule] = (refusals[rule] ?? 0) + 1;
    const limits = limitsFor(rulebook, base.role);
    const userKey = userAdmissionKeyOf(ring, base.principal.userKey, userPrefix);
    const full = recording ? evidence({ ...base, outcome: 'deny', rulesFired: [rule, ...also] }) : undefined;
    // A record its arguments (the raw profile) would push past the record limit is written without them, and says so
    // (`cut: ['args']`), so the refusal still leaves its record, as a call's does (`commitDenied`, T-S2; 20-RV-5).
    const record = full === undefined ? undefined : fitRecord(store, full, 'plan').record;
    try {
      while (await base.place.turn()) {
        const found = await store.get<UserAdmission>(userKey, { fresh: true });
        const own = found?.value ?? EMPTY_USER;
        // After a content-key switch the merged bucket is what is spent (21A-18): the carried counters' tokens count too.
        const older = pruneCarried(await carriedAdmission(store, ring, base.principal.userKey, userPrefix), base.now, burst);
        const charged = takeToken(older.length === 0 ? own : mergeAdmission(own, older, limits, base.now), limits, base.now);
        const next = charged === undefined ? undefined : withMergedBalance(own, charged);
        const batch: CommitBatch = { expect: { [userKey]: found?.version ?? 0 }, put: next === undefined ? {} : { [userKey]: next } };
        const committed = await store.commit(withRecords(batch, { evidence: record === undefined ? [] : [record] }), { onQueued: base.place.done });
        if (committed.ok || !committed.conflict.startsWith('version:')) return planDenied(base.decisionId);
      }
      if (record !== undefined) await commitDenied(store, record);
    } catch {
      // The store failed: the answer doesn't change.
    }
    return planDenied(base.decisionId);
  };

  /**
   * Refuse for D9's causes or a newer generation (draft 2.3 row 0, 2.7), before anything is read or at the commit: no
   * creation-rate token is taken, the refusal is counted under its rule, and only its record is written, so its batch
   * writes no state and isn't fenced (draft 1.7 part 3). Best effort, as `deny`.
   */
  const denyUnwritten = async (
    base: { decisionId: string; principal: Principal; role: string | undefined; now: number; argHash: KeyedDigest | null; canonical: string | null },
    rule: string,
  ): Promise<CallToolResult> => {
    refusals[rule] = (refusals[rule] ?? 0) + 1;
    if (recording) await commitDenied(store, fitRecord(store, evidence({ ...base, outcome: 'deny', rulesFired: [rule] }), 'plan').record);
    return planDenied(base.decisionId);
  };

  const declareAt = async (place: AdmissionPlace, { decisionId, principal, role, args }: Parameters<PlanStore['declare']>[0]): Promise<CallToolResult> => {
    const now = clock();
    // D9 and a newer generation, before anything is read (draft 2.3 row 0).
    const blocked = opts.journalRefuses?.();
    if (blocked !== undefined) return denyUnwritten({ decisionId, principal, role, now, argHash: null, canonical: null }, blocked.rule);
    // D-18-51: no plan is made while the clock alarm is active; nothing is read or taken, and only the
    // refusal's record is written (board Q2 (a); 19-05).
    if (opts.clockRefuses?.() === true) {
      if (recording) {
        const record = evidence({ decisionId, principal, role, now, argHash: null, canonical: null, outcome: 'deny', rulesFired: ['clock.unavailable'] });
        await commitDenied(store, record);
      }
      return clockUnavailable(decisionId);
    }
    const ring = opts.contentKey();
    const request = parsePlanRequest(args);
    const canonical = request === undefined ? null : canonicalise(request);
    // Its records' argument hash, and a held plan's content hash (holds need a rulebook or a risk engine, so evidence).
    const argHash = canonical === null || !recording ? null : keyedDigest(ring, ARGS_LABEL, utf8(canonical));
    const base = { decisionId, principal, role, now, argHash, canonical, place };
    if (request === undefined) return deny(ring, base, 'plan.invalid_request');

    const planned = draft(request, role, now);
    if (!planned.ok) return deny(ring, base, planned.rule);
    let held = planned.held;
    const fired = [...planned.rulesFired];
    // Watch only: what enforce would have done, in enforce's order: the first refusing stage decides and no later stage
    // runs, a deny beats a hold, and an engine deny overrides the caps' hold (draft 2.3 rows 4 to 6).
    let would: { readonly outcome: 'deny' | 'hold'; readonly stage: 'plan_targets' | 'plan_caps' | 'plan_engine'; readonly rules: readonly string[] } | undefined;
    if (watching && planned.sensitiveMissing) would = { outcome: 'deny', stage: 'plan_targets', rules: ['plan.sensitive_without_targets'] };
    if (watching && would === undefined && planned.noLimit) would = { outcome: 'deny', stage: 'plan_caps', rules: ['plan.no_limit'] };

    // The configured engine may deny or hold a plan; it never widens one.
    if (opts.riskEngine !== undefined && would === undefined) {
      const caps: Record<string, Required<Limits>> = {};
      for (const tool of request.tools) {
        const cap = rulebook === undefined ? undefined : planCapFor(rulebook, role, tool);
        caps[tool] = Object.freeze({ calls: cap?.calls ?? 0, measure: cap?.measure ?? 0 });
      }
      const ctx: PlanContext = Object.freeze({
        decisionId,
        principal,
        role,
        request,
        caps: Object.freeze(caps),
        policyHash: policy,
        mode,
        now,
      });
      const decision = await runEngine(opts.riskEngine, ctx, opts.engineOptions);
      for (const hit of decision.rulesFired) fired.push(hit.id);
      // The engine's rule IDs are kept after the refusing rule, in both modes (B-21A-18).
      let hits = decision.rulesFired.map((hit) => hit.id);
      let refusal: string | undefined;
      if (decision.outcome === 'deny') {
        refusal = 'plan.engine_deny';
      } else if (decision.outcome === 'hold') {
        const named = decision.hold?.approverRole;
        if (held) {
          // The caps hold it too (21A, A-21): one hold, so one approver set. The engine's role must be exactly the
          // caps' roles; an engine that names none defers to them. The engine's rule IDs stay on the refusal's record.
          if (named !== undefined && !(planned.approvers.length === 1 && planned.approvers[0] === named)) refusal = 'plan.approvers_incompatible';
        } else {
          held = true;
          const approver = named ?? (rulebook === undefined ? undefined : planApproverFor(rulebook, role));
          if (approver === undefined) {
            refusal = 'plan.no_approver';
            hits = [];
          } else (planned.approvers as string[]).push(approver);
        }
      }
      if (refusal !== undefined) {
        if (!watching) return deny(ring, base, refusal, hits);
        would = { outcome: 'deny', stage: 'plan_engine', rules: [refusal, ...hits] };
      }
    }
    if (watching && would === undefined && held) would = { outcome: 'hold', stage: planned.held ? 'plan_caps' : 'plan_engine', rules: fired };
    // No plan hold is made in watch and no approver is asked: the plan is approved with what enforce would have done.
    if (watching) held = false;

    const handle = mint(PLAN_HANDLE_PREFIX);
    const planKey = planKeyOf(ring, handle);
    const holdId = held ? mint(HOLD_ID_PREFIX) : undefined;
    const holdKey = holdId === undefined ? undefined : holdKeyOf(ring, holdId);
    const planId = `plan_${randomBytes(16).toString('base64url')}`;
    const used: Record<string, Required<Limits>> = {};
    for (const tool of request.tools) used[tool] = Object.freeze({ calls: 0, measure: 0 });
    const plan: PlanRecord = {
      v: 2,
      id: planId,
      principalKey: principalDigest(principalRing(), principal),
      userKey: personDigest(ring, principal.userKey),
      role: role ?? null,
      tools: [...request.tools],
      limits: planned.limits,
      requested: planned.requested,
      used,
      targets: planned.targets,
      status: held ? 'pending' : 'approved',
      policyHash: policy,
      createdAt: now,
      expiresAt: planned.expiresAt,
      goal: request.goal,
      ...(holdKey === undefined ? {} : { holdKey }),
      binding: opts.binding?.().of(request.tools) ?? null,
      ...(watching ? { watch: { wouldBe: would?.outcome ?? null } } : {}),
    };
    // Draft §7 (20-RV-5): the plan's own records, measured as the writer measures them, with their keys, and refused
    // here, never by the writer. A plan within every request limit can still be over `recordBytes`: its plan record (ten
    // 128-byte tool names, each with ten 128-byte targets), at the largest it can become; and, under the raw profile,
    // its evidence record or an unused burst's, which carry the request as sent (whitespace a target's `trim` drops
    // included). Both are measured, as either may be written with the plan.
    const admitted = recording
      ? evidence({
          ...base,
          outcome: held ? 'hold' : 'allow',
          rulesFired: watching ? (would?.rules ?? fired) : fired,
          planId,
          ...(holdId === undefined ? {} : { holdId }),
          ...(watching ? { watchPlan: { wouldBe: would === undefined ? undefined : { outcome: would.outcome, stage: would.stage } } } : {}),
        })
      : undefined;
    // An unused burst's record (20-RV-12) is an alert written beside the plan's own, in the same batch and under the same
    // decision ID, only when a burst applies, which the state at commit decides, not the request. So it is never measured
    // to admit the plan: it takes the request's arguments when they fit and is written without them when they don't, as a
    // refusal's record is (`deny`). The `raw` profile's arguments stay on the records that decide the plan (`admitted`,
    // measured above), and a plan within its own limits is never refused for an alert.
    const burstRecord = (): CallerEvidenceRecord => {
      return fitRecord(store, evidence({ ...base, outcome: 'allow', rulesFired: ['plan.unused_burst'], phase: 'unused_burst' }), 'plan').record;
    };
    if (recordBytesOf(planKey, worstPlan(plan)) > PERSISTED_LIMITS.recordBytes || (admitted !== undefined && committedBytesOf(store, admitted) > PERSISTED_LIMITS.recordBytes)) {
      planRecordTooLarge += 1;
      return deny(ring, base, 'record_too_large');
    }

    // A plan hold's statement, sealed request and record (18-11): made once, before the batch; the record takes the
    // admission's `countsUntil` in the batch.
    let holdParts:
      | { readonly sealed: SealedBlob | undefined; readonly record: (countsUntil: number) => PlanHoldRecord }
      | undefined;
    if (holdKey !== undefined && holdId !== undefined) {
      const requesterSalt = randomBytes(16).toString('base64url');
      const requesterDigest = jsonDigest({ salt: requesterSalt, requester: requesterOf(principal) });
      const tenant = principal.tenant;
      const statementDigest = statementDigestOf(
        holdStatement({
          resource: opts.holds?.resource ?? DEFAULT_APPROVER_RESOURCE,
          holdId,
          hold: {
            kind: 'plan', tool: 'declare_intent', contentHash: argHash!, planId, policyHash: policy,
            approverRole: planned.approvers[0]!, approverRoles: planned.approvers,
            ...(tenant === undefined ? {} : { tenant }), facts: {}, createdAt: now, expiresAt: planned.expiresAt,
          },
          requesterDigest,
          planScope: { tools: plan.tools, limits: plan.limits, targets: plan.targets, expiresAt: plan.expiresAt },
        }),
      );
      const request: PlanHoldRequest = { v: 1, principal, role: role ?? null, requesterSalt, requesterDigest };
      let sealed: SealedBlob | undefined;
      let sealedId: SealedBlob | undefined;
      try {
        sealed = await opts.holds?.sealRequest(holdId, argHash!, Buffer.from(JSON.stringify(request), 'utf8'));
        // The hold ID too, as call holds keep it, under the associated data `id:<hold key>`.
        sealedId = await opts.holds?.sealRequest(`id:${holdKey}`, argHash!, Buffer.from(holdId, 'utf8'));
      } catch {
        return deny(ring, base, 'plan.seal_limit');
      }
      const callerKeys = callerKeysOf(ring, principal);
      const record = (countsUntil: number): PlanHoldRecord => ({
        v: 2,
        kind: 'plan',
        status: 'pending',
        planKey,
        planId,
        principalKey: plan.principalKey,
        userKey: plan.userKey,
        callerRole: role ?? null,
        tool: 'declare_intent',
        contentHash: argHash!,
        policyHash: policy,
        approverRole: planned.approvers[0]!,
        approverRoles: [...planned.approvers],
        ...(tenant === undefined ? {} : { tenant }),
        callerKeys,
        statementDigest,
        ...(sealedId === undefined ? {} : { sealedId }),
        binding: plan.binding ?? null,
        decisions: [],
        createdAt: now,
        expiresAt: planned.expiresAt,
        countsUntil,
        planScope: { tools: plan.tools, limits: plan.limits, targets: plan.targets, expiresAt: plan.expiresAt },
      });
      // Draft §7 (20-RV-2, as 20-07b for call holds): the sealed request at its real size and the hold record at the
      // largest it can become, each measured as the writer measures it, with its key. Over the limit, the plan is refused
      // here, never by the writer.
      if (
        recordBytesOf(holdKey, worstPlanHold(record(Number.MAX_SAFE_INTEGER))) > PERSISTED_LIMITS.recordBytes ||
        (sealed !== undefined && recordBytesOf(requestKeyOf(holdKey), sealed) > PERSISTED_LIMITS.recordBytes)
      ) {
        return deny(ring, base, 'record_too_large');
      }
      holdParts = { sealed, record };
    }

    const userKey = userAdmissionKeyOf(ring, principal.userKey, userPrefix);
    const limits = limitsFor(rulebook, role);
    // A turn ends once the batch is queued: the disk is waited for outside it. A batch that another writer made stale is
    // judged again, in a later turn.
    while (await place.turn()) {
      const userRec = await store.get<UserAdmission>(userKey, { fresh: true });
      const deployRec = await store.get<DeploymentAdmission>(deploymentKey, { fresh: true });
      let user = pruneUser(userRec?.value ?? EMPTY_USER, now, wasUsed, burst);
      // The person's counters carried under a retired content key count too, pruned at `now` first, and the merged
      // bucket is what is spent (21A-18); only the active key's record is written.
      const older = pruneCarried(await carriedAdmission(store, ring, principal.userKey, userPrefix), now, burst);
      const extra: EvidenceRecord[] = [];
      const unusedBurst = isUnusedBurst(user, burst);
      if (unusedBurst) {
        unusedBursts += 1;
        if (recording) extra.push(burstRecord());
        user = { ...user, unused: [] };
      }
      const deployment = pruneDeployment(deployRec?.value ?? EMPTY_DEPLOYMENT, now);
      const what = {
        key: planKey,
        expiresAt: planned.expiresAt,
        held,
        // Only a plan above its caps counts toward the above-cap limit, never an engine hold within them (R1-B-10).
        aboveCap: planned.held,
        now,
        // A watch plan weighs 1 and holds nothing (`held` is false); it is auto only when enforce would have approved it,
        // so a plan enforce would have held or denied is never counted as an unused auto-approved one (21A-19).
        ...(watching ? { auto: would === undefined } : {}),
      };
      const merged = older.length === 0 ? user : mergeAdmission(user, older, limits, now);
      const judged = older.length === 0 ? undefined : admit(merged, deployment, limits, what);
      const own = admit(user, deployment, limits, what);
      // The merged record is what is judged; the active record's own lists are what is written, with the merged bucket.
      const result = judged !== undefined && !judged.ok ? judged : judged === undefined || !own.ok ? own : { ...own, user: withMergedBalance(own.user, judged.user) };
      const expect = { [userKey]: userRec?.version ?? 0, [deploymentKey]: deployRec?.version ?? 0 };
      if (!result.ok) {
        // Nothing created; the refusal takes a creation-rate token while one is
        // left (R1-B-15), and its evidence, naming the limit, is written every
        // time (board Q2 (a); 19-05). A burst found on the way is recorded too,
        // and the person's record then keeps its reset. Its batch expects the
        // counts it was judged on: when they never land, it is judged again.
        const taken = takeToken(merged, limits, now);
        const charged = taken === undefined ? undefined : withMergedBalance(user, taken);
        const records = recording ? [...extra, fitRecord(store, evidence({ ...base, outcome: 'deny', rulesFired: [result.rule] }), 'plan').record] : [];
        const kept = charged ?? (unusedBurst ? user : undefined);
        const batch: CommitBatch = {
          expect: result.rule === 'plan.deployment_limit' ? expect : { [userKey]: userRec?.version ?? 0 },
          put: kept === undefined ? {} : { [userKey]: kept },
        };
        const committed = await store
          .commit(withRecords(batch, { evidence: records }), { onQueued: place.done })
          .catch(() => ({ ok: false as const, conflict: 'error' }));
        if (!committed.ok && unusedBurst) unusedBursts -= 1;
        if (!committed.ok && committed.conflict.startsWith('version:')) continue;
        refusals[result.rule] = (refusals[result.rule] ?? 0) + 1;
        if (committed.ok) forgetPruned(userRec?.value, now);
        return planDenied(decisionId);
      }
      // The person's record, measured as the writer measures it (20-RV-12): the lists the limits don't bound (above-cap
      // instants, unused plans) can grow it past `recordBytes`, and the writer would refuse the batch.
      if (recordBytesOf(userKey, result.user) > PERSISTED_LIMITS.recordBytes) {
        if (unusedBurst) unusedBursts -= 1;
        if (!held) planRecordTooLarge += 1;
        return deny(ring, base, 'record_too_large');
      }
      const put: Record<string, unknown> = { [userKey]: result.user, [deploymentKey]: result.deployment, [planKey]: plan };
      const batchExpect: Record<string, number> = { ...expect, [planKey]: 0 };
      const events: HoldEvent[] = [];
      if (holdKey !== undefined && holdId !== undefined && holdParts !== undefined) {
        const hold = holdParts.record(result.user.holds[result.user.holds.length - 1]!);
        put[holdKey] = hold;
        batchExpect[holdKey] = 0;
        if (holdParts.sealed !== undefined) {
          put[requestKeyOf(holdKey)] = holdParts.sealed;
          batchExpect[requestKeyOf(holdKey)] = 0;
        }
        events.push(
          planHoldEvent(
            {
              eventId: `evt_${randomBytes(16).toString('base64url')}`,
              type: 'hold.created',
              holdId,
              status: 'pending',
              approverRole: hold.approverRole,
              at: now,
            },
            hold.approverRoles,
          ),
        );
      }
      const committed = await store
        .commit(withRecords({ expect: batchExpect, put }, { evidence: admitted === undefined ? extra : [...extra, admitted], events }), { onQueued: place.done })
        .catch((error: unknown) => ({ ok: false as const, conflict: rejectionConflict(error) }));
      place.done();
      if (!committed.ok) {
        if (unusedBurst) unusedBursts -= 1;
        if (committed.conflict.startsWith('version:')) continue;
        // A batch that may still land (a timed-out durable wait, a failed journal): neither a refusal nor a plan, and no
        // record or token of ours (draft 2.7, round 4). If it lands it is an ordinary plan or plan hold.
        if (commitUnresolved(committed.conflict)) return unavailable(decisionId);
        // Never written (D9's causes, a newer generation): refused under the cause's rule, taking no token (21A-fix16).
        const never = neverWrittenRule(committed.conflict);
        if (never !== undefined) return denyUnwritten(base, never);
        // The writer's own refusal of a record (a measure here that fell short) is the rule's, as a hold's is.
        if (committed.conflict === 'record_too_large') {
          if (!held) planRecordTooLarge += 1;
          return deny(ring, base, 'record_too_large');
        }
        return deny(ring, base, 'plan.store_refused');
      }
      declared?.add(planKey);
      forgetPruned(userRec?.value, now);
      if (held) {
        plansHeld += 1;
        return planResultToWire({ status: 'held', plan_handle: handle, hold_id: holdId!, message: PLAN_HELD_TEXT });
      }
      plansApproved += 1;
      if (would?.outcome === 'deny') plansWouldDeny += 1;
      else if (would?.outcome === 'hold') plansWouldHold += 1;
      return planResultToWire(approvedResult(request, handle, planned.expiresAt));
    }
    return deny(ring, base, 'plan.store_contention');
  };

  /** A declare with its place in the line, which it has from its arrival on: no answer, and no error, leaves a turn behind. */
  const declare: PlanStore['declare'] = async (input) => {
    const place = line.join(input.principal.userKey);
    try {
      return await declareAt(place, input);
    } finally {
      place.done();
    }
  };

  /** A declare, refused or not, then a look at what earlier ones left. What the look meets changes no answer. */
  const declareAndLook = (kept: Declared): PlanStore['declare'] => async (input) => {
    const answer = await declare(input);
    kept.add(userAdmissionKeyOf(opts.contentKey(), input.principal.userKey, userPrefix));
    await kept.look(clock()).catch(() => undefined);
    return answer;
  };

  return {
    check,
    declare: declared === undefined ? declare : declareAndLook(declared),
    metrics: () =>
      Object.freeze({ refusals: Object.freeze({ ...refusals }), unusedBursts, plansApproved, plansHeld, plansWouldDeny, plansWouldHold, recordTooLargeAtDecision: planRecordTooLarge }),
  };
}

/** The largest keyed digest the records can hold (sha512, a 32-character key ID), as hold admission's estimates use. */
const MAX_KEYED: KeyedDigest = `hmac-sha512:${'k'.repeat(32)}:${'0'.repeat(128)}`;

/**
 * The largest record a plan can become (20-RV-5): `approved` (the longest
 * status; `pending` and `closed` are shorter), and each tool's usage at its
 * widest, calls and measure as safe integers of 16 digits. Nothing else in
 * a plan changes after it is written: a decision on its hold, the hold's
 * expiry and a key switch change only its status, and a call only its usage.
 * Its binding counts at its longest, whatever the mode (21B draft §5.5).
 */
function worstPlan(plan: PlanRecord): PlanRecord {
  const used: Record<string, Required<Limits>> = {};
  for (const tool of plan.tools) used[tool] = { calls: Number.MAX_SAFE_INTEGER, measure: Number.MAX_SAFE_INTEGER };
  return { ...plan, status: 'approved', used, binding: MAX_KEYED };
}

/**
 * The largest record a plan hold can become (20-RV-2): final (`approved`,
 * the longest status), a decision by each required role (one each, rule
 * AR), its final times and the refusal a changed tool server leaves, its
 * binding at its longest (21B draft §5.5). Its other fields never change.
 */
function worstPlanHold(record: PlanHoldRecord): PlanHoldRecord {
  return {
    ...record,
    status: 'approved',
    decisions: record.approverRoles.map((approverRole) => ({ decision: 'approve' as const, approverKey: MAX_KEYED, approverRole, at: Number.MAX_SAFE_INTEGER })),
    countsUntil: Number.MAX_SAFE_INTEGER,
    binding: MAX_KEYED,
    refusal: 'upstream_changed',
    finishedAt: Number.MAX_SAFE_INTEGER,
    tombstoneUntil: Number.MAX_SAFE_INTEGER,
  };
}

/** Who asked, as verified (ADR-004 `Requester`); the same shape call holds digest. */
export function requesterOf(principal: Principal): Record<string, unknown> {
  return {
    kind: principal.kind,
    issuer: principal.issuer,
    subject: principal.subject,
    ...(principal.clientId === undefined ? {} : { clientId: principal.clientId }),
    delegation: principal.delegation,
  };
}
