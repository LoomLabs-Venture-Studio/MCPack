/**
 * Call holds at rest (ADR-003 §5.1, §5.3, §5.5; ADR-004 `Hold`; D-18-16,
 * D-18-20).
 *
 * Store keys, all derived from the hold ID's keyed digest under the content
 * key (the raw hold ID is never a key):
 * - `hold/<d>`: the hold record (shared with 18-08's plan holds);
 * - `hold-request/<d>`: the sealed canonical request (purpose `request`);
 * - `hold-result/<d>`: the sealed result (purpose `result`), kept for the
 *   result retention period (default 24 h) after the hold is final;
 * - `hold-dedupe/<k>`: the dedupe index entry, keyed by a keyed digest of the
 *   principal key, the plan ID and the content hash;
 * - `hold-action/<d>`: a dead letter's operator actions (18-12,
 *   `src/approvals/dead-letter.ts`), kept apart from the hold record so the
 *   hold's worst-case size, checked when it is created, stays as it was.
 *
 * **Dead letters** (ADR-003 §5.10). An uncertain hold keeps its sealed request
 * until `deadLetterUntil` (the tool's `deadLetter.retentionDays`, default 7
 * days from when its latest execution became uncertain). Then the sweep
 * deletes the request and any error result kept for the operator, writes a
 * `dead_letter` evidence record (`dead_letter.retention_ended`), and leaves the hold
 * `uncertain` as a tombstone that can still be settled, until the later of 24
 * hours after that and its plan's expiry plus the margin. No event: the
 * hold's status doesn't change. The operation records of a hold's executions
 * are kept as long as the hold, and deleted with its tombstone.
 *
 * Every seal takes a seal number from the request key's one counter,
 * `seal-counter:<key check value>` in the {@link StateStore} (read plus
 * compare-and-set, {@link stateSealCounterStore}). A hold's creation also accounts for one
 * result seal per possible execution (`PERSISTED_LIMITS.attempts`), so a
 * result can always be sealed.
 *
 * After the result retention period the result is deleted and the hold stays
 * as a tombstone until the later of that and its plan's expiry plus a margin
 * (default 24 h); after that the hold ID is unknown (ADR-003 §5.5).
 *
 * With several copies the sweep runs in one at a time, the sweep duty's
 * holder (plan 19-12), and every commit it makes carries the duty's fence
 * ({@link SweepOptions}); an execution is marked `uncertain` once, however
 * many sweeps and settlements meet it (19-FIX-duties I-2).
 *
 * Plan holds (18-08, 18-11) live under the same `hold/` keys. The sweep moves a
 * pending one past its expiry to `expired` ({@link HoldStore.planExpireParts}),
 * and deletes a finished one (approved, denied or expired) once its tombstone
 * ends ({@link planHoldFinalTimes}), with its sealed request and every grant.
 *
 * The same sweep deletes the quotas' operation records past their retention
 * (`op/`) and usage windows whose buckets have all left the window
 * (`usage/`, `rolling/`; D-18-44).
 *
 * @since v2.0 (Phase 18)
 */
import { createHash, randomBytes } from 'node:crypto';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { canonicalise } from '../canonical.js';
import { PERSISTED_LIMITS } from '../contracts.js';
import type { Principal } from '../contracts.js';
import { DEFAULT_HASH_ALG, keyedDigest, verifyKeyedDigest } from '../crypto/digest.js';
import type { Decision } from '../engine/risk-engine.js';
import { engineHitsOf, RULE_ENGINE } from '../engine/rule-engine.js';
import { parseDigest } from '../journal/format.js';
import type { Digest, HashAlg, KeyedDigest } from '../crypto/digest.js';
import { open, seal, sealAd, SEAL_BLOCK, SealCounter, sealCounterKey, SealLimitError } from '../crypto/seal.js';
import type { SealBlock, SealCounterOptions, SealCounterStore, SealedBlob } from '../crypto/seal.js';
import { admitPrincipal } from '../identity/limits.js';
import { ephemeralKeyRing, retiredRing } from '../keys/provider.js';
import { CARRIED_KEY } from '../journal/chain.js';
import { carriedIds } from '../journal/compaction.js';
import type { LoadedKey, LoadedKeyRing } from '../keys/provider.js';
import { HOLD_ID_PREFIX, holdKeyOf, planHoldEvent, principalDigest, recordedCaller } from '../plans/plan-store.js';
import type { PlanHoldRecord } from '../plans/plan-store.js';
import { buildCallerEvidence, buildHoldEvent, evidenceKey, fitRecord, toolRefOf, withRecords } from '../state/records.js';
import type { CallerEvidenceRecord, CommitBatch, EvidenceRecord, Facts, HoldEvent, HoldStatus, ReadOptions, StateStore } from '../state/store.js';
import type { OperationRecord } from '../pipeline/reserve.js';
import { isSpent } from '../pipeline/rolling.js';
import type { WindowRecord } from '../pipeline/rolling.js';
import { writeAtReset } from '../session/over-time.js';
import type { Change, ResetGuard } from '../session/over-time.js';
import type { ClockLowering } from '../session/record.js';

const CONTENT_LABEL = 'mcpack-hold-content-v1';
const DEDUPE_LABEL = 'mcpack-hold-dedupe-v1';
const CALLER_LABEL = 'mcpack-caller-key-v1';

/** Result retention after a hold is final (ADR-003 §5.5). */
export const RESULT_RETENTION_MS = 24 * 3600 * 1000;
/** Tombstone margin after the plan's expiry (ADR-003 §5.5). */
export const TOMBSTONE_MARGIN_MS = 24 * 3600 * 1000;

const utf8 = (text: string): Uint8Array => Buffer.from(text, 'utf8');

/** Mint a hold ID: the prefix plus 192 random bits in base64url. */
export function mintHoldId(): string {
  return `${HOLD_ID_PREFIX}${randomBytes(24).toString('base64url')}`;
}

/** The store key of a hold's sealed request. */
export function requestKeyOf(holdKey: string): string {
  return `hold-request/${holdKey.slice('hold/'.length)}`;
}

/**
 * Whether a dead letter's retention has ended, by gate time. From that moment
 * its stored request counts as deleted, whether or not the sweep has run
 * (ADR-003 §5.10: kept for at most the retention). The principal-key switch
 * still reads one for the caller's pseudonym alone: nothing is shown or sent,
 * and a hold left with the old pseudonym couldn't be settled.
 */
export function deadLetterEnded(record: { readonly status?: unknown; readonly deadLetterUntil?: unknown }, now: number): boolean {
  return record.status === 'uncertain' && typeof record.deadLetterUntil === 'number' && now >= record.deadLetterUntil;
}

/** The store key of a hold's sealed result. */
export function resultKeyOf(holdKey: string): string {
  return `hold-result/${holdKey.slice('hold/'.length)}`;
}

/**
 * The store key of a hold's approval grant (ADR-004 `ApprovalGrant`): one per
 * decision, `index` 0 for a call hold, the role's position for a plan hold
 * (D-18-42). Written with `expect: 0`, so a grant is recorded once.
 */
export function grantKeyOf(holdKey: string, index: number): string {
  return `hold-grant/${holdKey.slice('hold/'.length)}/${index}`;
}

/**
 * The store key of a dead letter's operator actions (18-12): who settled or
 * re-dispatched which execution, so a repeated action by the same operator
 * gets the current status (ADR-003 §5.10).
 */
export function actionKeyOf(holdKey: string): string {
  return `hold-action/${holdKey.slice('hold/'.length)}`;
}

/** How long a dead letter keeps its sealed request by default (ADR-003 §5.10). */
export const DEAD_LETTER_RETENTION_MS = 7 * 24 * 3600 * 1000;

/**
 * A tool's dead-letter retention in ms: its rule's `deadLetter.retentionDays`,
 * else {@link DEAD_LETTER_RETENTION_MS} (ADR-003 §5.10).
 *
 * @since v2.0 (Phase 18)
 */
export function deadLetterRetentionMs(rule: { readonly deadLetter?: { readonly retentionDays?: number } } | undefined): number {
  const days = rule?.deadLetter?.retentionDays;
  return days === undefined ? DEAD_LETTER_RETENTION_MS : days * 24 * 3600 * 1000;
}

/** The input of a content hash: the tool and its canonical arguments. */
const contentInput = (tool: string, canonicalArgs: string): Uint8Array => utf8(`${JSON.stringify(tool)},${canonicalArgs}`);

/**
 * The keyed content hash of a call: the canonical `{tool, args}` under the
 * content key (ADR-004 `Hold.contentHash`).
 *
 * @since v2.0 (Phase 18)
 */
export function contentHashOf(ring: LoadedKeyRing, tool: string, canonicalArgs: string): KeyedDigest {
  return keyedDigest(ring, CONTENT_LABEL, contentInput(tool, canonicalArgs));
}

/** Whether `canonicalArgs` for `tool` has the content hash `hash`, under any key of the ring. */
export function matchesContentHash(ring: LoadedKeyRing, tool: string, canonicalArgs: string, hash: string): boolean {
  return verifyKeyedDigest(ring, CONTENT_LABEL, contentInput(tool, canonicalArgs), hash);
}

/** The dedupe index key: principal, plan and content hash (ADR-003 §5.1). */
export function dedupeKeyOf(ring: LoadedKeyRing, quotaKey: string, planId: string | null, contentHash: string): string {
  return `hold-dedupe/${keyedDigest(ring, DEDUPE_LABEL, utf8(JSON.stringify([quotaKey, planId, contentHash])))}`;
}

/**
 * Keyed digests of a principal's identifiers (ADR-004 `Hold.callerKeys`), so
 * rule AR's self-approval check (ADR-003 §5.2 rule 4) works after the sealed
 * request is deleted. Each side of the comparison is built the same way: the
 * hold stores the caller's at creation; the check computes the approver's.
 *
 * - `person`: the person key (`userKey`);
 * - `subject`: the token's own issuer and `sub`;
 * - `issuer`: the token's issuer alone, to tell whether two tokens' issuers
 *   differ (the ambiguity rule, QA M6);
 * - `client`: the OAuth client ID, when there is one;
 * - `alone`: the subject alone of every member (its own `sub` and each hop's
 *   subject), which an issuer-less hop on the other side is compared with;
 * - `hops`: each delegation hop as issuer and subject (an issuer-less hop
 *   under the token's issuer), plus `subjectOnly` for an issuer-less hop.
 *
 * @since v2.0 (Phase 18)
 */
export interface CallerKeys {
  readonly person: KeyedDigest;
  readonly subject: KeyedDigest;
  readonly issuer: KeyedDigest;
  readonly client?: KeyedDigest;
  readonly alone: readonly KeyedDigest[];
  readonly hops: readonly { readonly hop: KeyedDigest; readonly subjectOnly?: KeyedDigest }[];
}

/**
 * The {@link CallerKeys} of a principal, under the content key.
 *
 * @since v2.0 (Phase 18)
 */
export function callerKeysOf(ring: LoadedKeyRing, principal: Principal): CallerKeys {
  const k = (value: unknown): KeyedDigest => keyedDigest(ring, CALLER_LABEL, utf8(JSON.stringify(value)));
  return {
    person: k(['person', principal.userKey]),
    subject: k(['subject', principal.issuer, principal.subject]),
    issuer: k(['issuer', principal.issuer]),
    ...(principal.clientId === undefined ? {} : { client: k(['client', principal.clientId]) }),
    alone: [principal.subject, ...principal.delegation.map((hop) => hop.subject)].map((subject) => k(['hop', subject])),
    hops: principal.delegation.map((hop) => ({
      hop: k(['subject', hop.issuer ?? principal.issuer, hop.subject]),
      ...(hop.issuer === undefined ? { subjectOnly: k(['hop', hop.subject]) } : {}),
    })),
  };
}

/**
 * The {@link CallerKeys} of `principal` made comparable with `stored` (19-15):
 * under the key `stored` names, active or retired, so rule AR's
 * self-approval and self-action check (ADR-003 §5.2 rule 4) still matches
 * after a key switch. Undefined when that key isn't loaded: the caller then
 * fails closed (ADR-004 decision 9: "if it is gone, an action on such a hold
 * is refused").
 *
 * @since v2.0 (Phase 19)
 */
export function callerKeysFor(ring: LoadedKeyRing, principal: Principal, stored: CallerKeys): CallerKeys | undefined {
  const id = /^hmac-[a-z0-9]+:([A-Za-z0-9_-]{1,32}):/.exec(stored.person)?.[1];
  if (id === undefined || id === ring.active.id) return callerKeysOf(ring, principal);
  const old = retiredRing(ring, id);
  return old === undefined ? undefined : callerKeysOf(old, principal);
}

/**
 * A hold's content hash as an evidence record may carry it (19-15; ADR-004
 * decision 9): the hash when the active content key made it, else null. A
 * dead letter carried across a content-key switch keeps its old hash in its
 * own record only; evidence about it after the switch names no argument hash.
 *
 * `alg` is the active hash setting's algorithm: the hash is named
 * `hmac-<alg>:<key ID>:`, so one made under another method counts as made
 * under another key (21A-05; contracts draft §5.1).
 *
 * @since v2.0 (Phase 19)
 */
export function fittingArgHash(ring: LoadedKeyRing, hash: KeyedDigest, alg: HashAlg): KeyedDigest | null {
  return hash.startsWith(`hmac-${alg}:${ring.active.id}:`) ? hash : null;
}

// ─── Two sources holding (21A-16a; contracts draft 4) ───────────────────────────

/** Which source held: the built-in rule engine (`rules`) or `config.riskEngine` (`engine`). */
export type EngineMember = 'rules' | 'engine';

/** One engine's answer at stage 7 (or at a run's re-check), with the source it came from. */
export interface EngineRun {
  readonly member: EngineMember;
  readonly decision: Decision;
}

/** The `member` of a decision that arrived without its run (a direct admission): the built-in engine names itself. */
export const memberOf = (decision: Decision): EngineMember => (decision.engine.name === RULE_ENGINE.name ? 'rules' : 'engine');

/** The runs of the engines that decided `hold`, in firing order. */
export const holdersOf = (runs: readonly EngineRun[]): readonly EngineRun[] => runs.filter((run) => run.decision.outcome === 'hold');

/**
 * The distinct IDs of every hit an engine returned, sorted: its full list before any cap (`engineHitsOf`), else the
 * listed ones.
 */
export function fullRuleIds(decision: Decision): readonly string[] {
  return engineHitsOf(decision)?.holdIds ?? [...new Set(decision.rulesFired.map((hit) => hit.id))].sort();
}

/** The distinct IDs of every holder's full list: what the hold limit of 16 counts. */
export const holdUnionSize = (holders: readonly EngineRun[]): number => new Set(holders.flatMap((run) => fullRuleIds(run.decision))).size;

/** A holder's approver role: its own `hold.approverRole`, else the tool rule's; undefined when neither names one. */
export const holderRole = (run: EngineRun, rule: { readonly hold?: { readonly approverRole: string } } | undefined): string | undefined =>
  run.decision.hold?.approverRole ?? rule?.hold?.approverRole;

/**
 * One member per engine that ran: `null` when it ran and didn't hold, else the sorted distinct IDs of its full list
 * (`[]` for a hold with no hits). An engine that didn't run has no member, so a removed or added engine differs.
 */
export function holdMembersOf(runs: readonly EngineRun[]): Readonly<Record<string, readonly string[] | null>> {
  const members: Record<string, readonly string[] | null> = {};
  for (const run of runs) members[run.member] = run.decision.outcome === 'hold' ? fullRuleIds(run.decision) : null;
  return members;
}

/** The digest of {@link holdMembersOf}, in hash method `alg` (the active one when a hold is made, the stored one's at a run). */
export function holdRulesDigestOf(members: Readonly<Record<string, readonly string[] | null>>, alg: HashAlg = DEFAULT_HASH_ALG): Digest {
  return `${alg}:${createHash(alg).update(canonicalise(members), 'utf8').digest('hex')}`;
}

/**
 * FU-13 across holders (contracts draft 4, "At the re-check"): whether what the engines say now is exactly the hold the
 * approver answered. Nothing holding passes (the rules relaxed). Otherwise every holder names one role and it is the
 * stored one, the union of the holders' full lists is at most 16, and the digest of every engine's fresh member, made in
 * the method the stored digest names, equals the stored one. A `v: 1` hold has no digest and never passes.
 */
export function sameHold(
  record: Pick<CallHoldRecord, 'approverRole' | 'holdRulesDigest'>,
  runs: readonly EngineRun[],
  rule: { readonly hold?: { readonly approverRole: string } } | undefined,
): boolean {
  const holders = holdersOf(runs);
  if (holders.length === 0) return true;
  const roles = new Set(holders.map((run) => holderRole(run, rule)));
  if (roles.size !== 1 || !roles.has(record.approverRole)) return false;
  if (holdUnionSize(holders) > PERSISTED_LIMITS.rulesFired) return false;
  const alg = parseDigest(record.holdRulesDigest)?.alg;
  return alg !== undefined && holdRulesDigestOf(holdMembersOf(runs), alg) === record.holdRulesDigest;
}

/**
 * The alternates that may also decide a hold: its `alsoApprovedBy` when it is the rule's own role that holds (a `v: 2`
 * hold stores it already filtered), never beside an engine-chosen role. A `v: 1` hold can't say how many engines held
 * it, so its alternates apply only under the rule's own role (contracts draft 4, N6).
 */
export function alternatesOf(
  record: Pick<CallHoldRecord, 'v' | 'approverRole' | 'alsoApprovedBy'>,
  rule: { readonly hold?: { readonly approverRole: string } } | undefined,
): readonly string[] {
  return record.v === 2 || rule?.hold?.approverRole === record.approverRole ? record.alsoApprovedBy : [];
}

/** The values of {@link ExecutionErrorClass} this version writes: MCPack's own code uses this closed list. */
export type KnownExecutionErrorClass = 'handler_timeout' | 'lost_reply' | 'copy_died' | 'switch' | 'tool_error';

/**
 * Why a run's outcome is unknown (ADR-004 `ExecutionErrorClass`); coarse, never upstream text. An open union: a later version may add a value.
 * A reader that meets one it doesn't know reads the hold again before deciding anything; an unknown value never means
 * that the call did not run (docs/contracts.md §6).
 */
export type ExecutionErrorClass = KnownExecutionErrorClass | (string & {});

/**
 * One run of a call hold as stored (ADR-004 `ExecutionRecord`, which is the
 * operator's view of it, `src/approvals/dead-letter.ts`); written by the run
 * on approval (18-11). `opKey` names the execution's own operation record, whose
 * charges a settlement releases or commits and a re-dispatch's cumulative
 * re-check leaves out (FU-11); it is kept on the hold so it outlives the
 * sealed request (the principal it is keyed with).
 *
 * @since v2.0 (Phase 18)
 */
export interface StoredExecution {
  readonly id: string;
  readonly attempt: number;
  readonly startedAt: number;
  readonly reservedAt: number;
  readonly deadline: number;
  readonly outcome: 'running' | 'completed' | 'failed' | 'uncertain' | 'settled_done' | 'settled_not_done';
  readonly errorClass?: ExecutionErrorClass;
  readonly finishedAt?: number;
  /** A proxy upstream's run that never left the gate (21B contracts draft 3.4), always `failed`; absent on every other run and on older records. */
  readonly notSent?: true;
  /** The HTTP status the tool server answered with instead of a result. */
  readonly httpStatus?: number;
  readonly opKey: string;
}

/**
 * The index of the execution a hold follows: its last one that wasn't *not sent* (21B contracts draft 3.4). A run that
 * never left the gate says nothing about an earlier one, which then decides again. -1 when there is none.
 *
 * @since v2.0 (Phase 21)
 */
export function decidingIndex(executions: readonly Pick<StoredExecution, 'notSent'>[]): number {
  let at = executions.length - 1;
  while (at >= 0 && executions[at]!.notSent === true) at -= 1;
  return at;
}

/** Whether an approved call was run and never sent: its hold is `failed`, and nothing ran. */
export function neverSent(record: Pick<CallHoldRecord, 'executions'>): boolean {
  return record.executions.length > 0 && decidingIndex(record.executions) === -1;
}

/**
 * One recorded decision on a hold (rule AR rule 6): who decided, in which
 * role, what and when. A call hold has at most one; a plan hold one per
 * required role (D-18-42). The approver is named only by a keyed digest.
 *
 * @since v2.0 (Phase 18)
 */
export interface RecordedDecision {
  readonly decision: 'approve' | 'deny';
  readonly approverKey: KeyedDigest;
  readonly approverRole: string;
  readonly at: number;
}

/** The values of {@link HoldRefusal} this version writes: MCPack's own code uses this closed list. */
export type KnownHoldRefusal =
  | 'request_unreadable'
  | 'caller_inactive'
  | 'plan_expired'
  | 'policy_changed'
  | 'tool_not_available'
  | 'over_limits'
  | 'rules_changed'
  /** The tool server the hold was made for, or MCPack's access to it, has changed (21B draft §5.5). Also on an `expired` hold. */
  | 'upstream_changed';

/**
 * Why an approved call did not run (ADR-004 `HoldRefusal`). An open union: a later version may add a value.
 * A reader that meets one it doesn't know reads the hold again before deciding anything; an unknown value never means
 * that the call did not run (docs/contracts.md §6).
 */
export type HoldRefusal = KnownHoldRefusal | (string & {});

/** Why a startup ends a hold or plan nobody decided (`./legacy.ts`). @since v2.0 (Phase 21) */
export type EndReason = 'legacy' | 'upstream_changed';

/**
 * A stored call hold (ADR-004 `Hold`, kind `call`). The raw hold ID is kept
 * only sealed (`sealedId`), so the expiry sweep and a dedupe hit can name it.
 * `statementDigest` is the digest of the hold's statement, computed once at
 * creation (`src/approvals/statement.ts`).
 *
 * @since v2.0 (Phase 18)
 */
export interface CallHoldRecord {
  /**
   * 2 from 21A: `holdRulesDigest` in place of `holdRules`, and `alsoApprovedBy` already filtered to a hold whose role is
   * the rule's own (contracts draft 4). A `v: 1` record, from before, still reads.
   */
  readonly v: 1 | 2;
  readonly kind: 'call';
  readonly status: HoldStatus;
  /** The keyed digest of the caller's `quotaKey` ({@link principalDigest}); never the raw key (R1-C-4). */
  readonly principalKey: KeyedDigest;
  /** The keyed digest of the caller's `userKey` (`personDigest`); never the raw key (R1-C-4). */
  readonly userKey: KeyedDigest;
  /** The caller's role when the call was held, null for none: the `role` of every evidence record about the hold, approvals and dead-letter actions included (board Q6a; 19-FORMAT-DRAFT §3.2). */
  readonly callerRole: string | null;
  readonly tool: string;
  readonly contentHash: KeyedDigest;
  readonly planId: string | null;
  readonly planExpiresAt: number | null;
  readonly policyHash: Digest;
  readonly approverRole: string;
  readonly alsoApprovedBy: readonly string[];
  readonly callerKeys: CallerKeys;
  /** `v: 1` only: the rule IDs of the first holder. */
  readonly holdRules?: readonly string[];
  /**
   * `v: 2` only: the digest, in the hash method it names, of what each engine that ran at stage 7 said
   * ({@link holdMembersOf}), so FU-13 compares every holder on its own at the run ({@link sameHold}).
   */
  readonly holdRulesDigest?: Digest;
  readonly tenant?: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly facts: Facts;
  /** The digest of the hold's statement, persisted at creation (QA LOW-7; ADR-004 `Hold.statementDigest`). */
  readonly statementDigest: Digest;
  readonly executions: readonly StoredExecution[];
  /** The decision recorded on the hold, once there is one (rule AR rule 6). */
  readonly decided?: RecordedDecision;
  /** While the hold is a dead letter: when its sealed request is deleted if no operator settles it (ADR-003 §5.10). */
  readonly deadLetterUntil?: number;
  /** The hold ID, sealed under the request key (associated data names the hold key). */
  readonly sealedId: SealedBlob;
  /** The dedupe index entry pointing at this hold while it is pending. */
  readonly dedupeKey: string;
  /**
   * The tool server the call was held for (21B draft §5.5; `UpstreamBinding`): null for an own tool and in build and wrap
   * mode, absent on a hold an earlier development build wrote. It never leaves the journal.
   */
  readonly binding?: KeyedDigest | null;
  /** Result seals accounted for at creation under `sealKeyId`, not yet used. */
  readonly sealKeyId: string;
  /**
   * The check value of that request key's bytes. A carried seal is used only
   * when the active request key has both this ID and this check value, so a
   * key whose bytes changed under the same ID takes a fresh seal (R1-B-14, R1-C-5).
   */
  readonly sealKeyCheck: string;
  readonly resultSeals: number;
  readonly refusal?: HoldRefusal;
  /**
   * A run refused by a secret limit (a cap-derived plan limit or a rolling
   * cap): the check-back answers the generic refusal instead of the
   * over-limits hint, so no answer to the agent depends on a cap (D-18-41).
   */
  readonly genericAnswer?: true;
  readonly finishedAt?: number;
  /** Until when a stored result is kept. */
  readonly resultUntil?: number;
  /**
   * The old high-water mark of the clock reset that lowered `resultUntil` ({@link lowerAnswers}). Its 22 bytes need no
   * room of their own at admission: that counts eight executions with four times each at 16 digits, and a time has 13.
   */
  readonly reset?: number;
  /** Until when the tombstone answers a check-back; then the hold ID is unknown. */
  readonly tombstoneUntil?: number;
}

/** A sealed request's plaintext (ADR-003 §5.3). */
export interface StoredRequest {
  readonly v: 1;
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly principal: Principal;
  readonly role: string | null;
  readonly planId: string | null;
  /**
   * The caller's `plan_handle` for the hold's plan, so the run on approval
   * re-checks and charges exactly that plan through the plan store (ADR-003
   * §5.4 checks 4 to 6; H-2). Kept only sealed, and deleted with the request.
   */
  readonly planHandle: string | null;
  readonly policyHash: Digest;
  /** `mcpack-idk2-` plus 128 random bits; never shown to the agent (ADR-003 §5.4). */
  readonly idempotencyKey: string;
  readonly requestSalt: string;
  readonly requestDigest: Digest;
  readonly requesterSalt: string;
  readonly requesterDigest: Digest;
}

/**
 * A sealed request's principal, its quota key under the current name
 * (contracts draft §8.1, B-20-1). A request sealed before 20-14a names the
 * key `budgetKey`: a stored principal with a string `budgetKey` and no
 * `quotaKey` is read with `quotaKey` set to that value, and without
 * `budgetKey`. The value is the same, so no digest, pseudonym, MAC or state
 * key changes. Writers write `quotaKey` only. Anything else comes back as it
 * is. Every reader of a sealed principal goes through it:
 * {@link readStoredPrincipal} (`openStoredRequest`, and the plan hold's
 * `openPlanRequest`) and the principal-key switch's `callerOf`. Nothing else
 * reads the old name: a custom resolver's principal with `budgetKey` fails
 * draft §7's check like any malformed principal.
 *
 * @since v2.0 (Phase 20)
 */
export function storedPrincipalFields(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.hasOwn(value, 'quotaKey')) return value;
  // The read fallback: sealed before the rename, the same key under its old name.
  const { budgetKey, ...rest } = value as Record<string, unknown>;
  return typeof budgetKey === 'string' ? { ...rest, quotaKey: budgetKey } : value;
}

/**
 * A principal read back from a sealed request: a call hold's
 * {@link StoredRequest} or a plan hold's `PlanHoldRequest` (contracts draft
 * §8.1). Read as {@link storedPrincipalFields} says, then, since it comes
 * from storage and not from the principals MCPack made or admitted, put
 * through draft §7's check again (`admitPrincipal`: copy, check,
 * deep-freeze). The checked copy, or undefined when it fails: a principal
 * sealed before 20-07 can be over the identity limits, and its reader then
 * treats the request as unreadable, which fails closed. No operator line:
 * the hold's own refusal (`hold.request_unreadable`) records it.
 *
 * @since v2.0 (Phase 20)
 */
export function readStoredPrincipal(value: unknown): Principal | undefined {
  return admitPrincipal(Object.freeze(storedPrincipalFields(value)));
}

/** A stored result: sealed, with whether it was cut to `heldResultBytes` and its full length. */
export interface StoredResult {
  readonly sealed: SealedBlob;
  readonly truncated: boolean;
  readonly bytes: number;
}

/** The dedupe index entry. */
export interface DedupeEntry {
  readonly holdKey: string;
  /**
   * The decision that held the call: the one its `held` record names, and the one a repeat of the call is told.
   * An entry written by an earlier development build has none.
   */
  readonly decisionId?: string;
}

/**
 * The seal counter's slice of a {@link StateStore}: one integer per key,
 * read fresh and written by compare-and-set (`seal-counter:<check value>`).
 * A missing key is version 0, as `CommitBatch.expect` reads it.
 *
 * @since v2.0 (Phase 18)
 */
export function stateSealCounterStore(store: StateStore): SealCounterStore {
  return {
    async get(key) {
      const found = await store.get<number>(key, { fresh: true });
      return found === undefined ? undefined : { value: found.value, version: found.version };
    },
    async compareAndSet(key, expectedVersion, value) {
      const result = await store.commit({ expect: { [key]: expectedVersion ?? 0 }, put: { [key]: value } });
      return result.ok;
    },
  };
}

/** The result's text, cut to `bytes` UTF-8 bytes at a code point boundary. */
function cutText(text: string, units: number): string {
  let n = units;
  const code = text.charCodeAt(n - 1);
  if (n > 0 && code >= 0xd800 && code <= 0xdbff) n -= 1;
  return text.slice(0, n);
}

/** The fixed text that marks a result cut to fit `heldResultBytes`. */
export const TRUNCATED_RESULT_TEXT = (bytes: number): string =>
  `[MCPack: this result was cut to fit 8 KiB; its full length was ${bytes} bytes.]`;

/**
 * A held call's result as stored for the check-back (ADR-003 §5.4; G10): as
 * is up to `heldResultBytes` (8 KiB) of JSON; a longer one keeps its text
 * content cut to fit, followed by one text item marking it truncated with its
 * full length. Other content items are dropped from a cut result; `isError`
 * is kept.
 *
 * @since v2.0 (Phase 18)
 */
export function truncateResult(
  result: CallToolResult,
  limit: number = PERSISTED_LIMITS.heldResultBytes,
): { readonly result: CallToolResult; readonly truncated: boolean; readonly bytes: number } {
  const bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
  if (bytes <= limit) return { result, truncated: false, bytes };
  const text = result.content
    .filter((item): item is { type: 'text'; text: string } => item.type === 'text')
    .map((item) => item.text)
    .join('\n');
  const build = (units: number): CallToolResult => ({
    content: [
      { type: 'text', text: cutText(text, units) },
      { type: 'text', text: TRUNCATED_RESULT_TEXT(bytes) },
    ],
    ...(result.isError === true ? { isError: true } : {}),
  });
  const size = (units: number): number => Buffer.byteLength(JSON.stringify(build(units)), 'utf8');
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (size(mid) <= limit) lo = mid;
    else hi = mid - 1;
  }
  return { result: build(lo), truncated: true, bytes };
}

/**
 * What the hold store is built from.
 *
 * @since v2.0 (Phase 18)
 */
export interface HoldStoreOptions {
  readonly store: StateStore;
  /** The content key ring (hold keys, content hashes, caller keys); read on every use. */
  contentKey(): LoadedKeyRing;
  /**
   * The principal key ring (board Q6b; 19-FORMAT-DRAFT §4): the caller's
   * pseudonym on holds and in evidence, and the approver's; read on every
   * use. Default: a random per-store key (tests).
   */
  principalKey?(): LoadedKeyRing;
  /** The request key ring (sealing); read on every use. */
  requestKey(): LoadedKeyRing;
  /** Gate time; default `Date.now`. */
  now?(): number;
  readonly resultRetentionMs?: number;
  readonly tombstoneMarginMs?: number;
  /** Seal numbers one counter reservation takes (default 4,096). */
  readonly sealBlock?: number;
  readonly sealCounter?: SealCounterOptions;
  /** A tool's dead-letter retention in ms (the rulebook's, {@link deadLetterRetentionMs}); default 7 days. */
  deadLetterMs?(tool: string): number;
}

/** A hold as read: its store key and version, and the record. */
export interface ReadHold {
  readonly key: string;
  readonly version: number;
  readonly record: CallHoldRecord;
}

/**
 * The hold store: reading, sealing, results and the sweep.
 *
 * @since v2.0 (Phase 18)
 */
export interface HoldStore {
  readonly store: StateStore;
  contentKey(): LoadedKeyRing;
  /** The principal key ring: the caller's and the approver's pseudonyms (19-05). */
  principalKey(): LoadedKeyRing;
  requestKey(): LoadedKeyRing;
  now(): number;
  readonly resultRetentionMs: number;
  readonly tombstoneMarginMs: number;
  /** A call hold by its ID, or undefined (unknown, or a plan hold). */
  read(holdId: string, opts?: ReadOptions): Promise<ReadHold | undefined>;
  /** A call hold by its store key. */
  readByKey(key: string, opts?: ReadOptions): Promise<ReadHold | undefined>;
  /** Take `count` seals under the active request key (all or nothing; `SealLimitError` when they can't be had). */
  takeSeals(count: number): Promise<SealBlock>;
  /**
   * The hold ID of a record, call or plan, from its sealed form. Throws when
   * it has none (a plan hold made without sealing) or it doesn't open.
   */
  holdIdOf(key: string, record: { readonly sealedId?: SealedBlob; readonly contentHash: string }): string;
  /** The stored result of a hold, if one is kept. */
  readResult(holdId: string, hold: ReadHold): Promise<CallToolResult | undefined>;
  /**
   * Store a run's result and make the hold final (`completed` or `failed`),
   * for a hold in `executing` or `uncertain` (ADR-003 §5.4). False when the
   * hold changed meanwhile.
   */
  recordResult(input: {
    readonly holdId: string;
    readonly result: CallToolResult;
    readonly status: 'completed' | 'failed';
    readonly decisionId: string;
  }): Promise<boolean>;
  /**
   * The batch parts that move a pending (or, for the startup pass, approved) hold to `expired`. The `expired` record
   * names `hold.expired` (the sweep's and a late decision's), or, with `reason` (the startup pass,
   * {@link ../holds/legacy.js}), `hold.legacy` or `hold.upstream_changed`; the latter is kept as the hold's `refusal`.
   */
  expireParts(holdId: string, hold: ReadHold, now: number, decisionId: string, reason?: EndReason): ExpireParts;
  /**
   * The batch parts that end a pending plan hold as `expired` (review round
   * 1): the record final with its tombstone end, its sealed request deleted,
   * the `expired` evidence record, and a `hold.expired` event carrying every
   * approver role (D-18-42). It keeps counting toward the person's pending
   * holds until its original end (D-18-49). With `reason` (the startup pass), the record names `plan.legacy` or
   * `plan.upstream_changed`; the latter is kept as the hold's `refusal`.
   */
  planExpireParts(holdId: string, hold: ReadPlanHold, now: number, decisionId: string, reason?: EndReason): BatchParts;
  /** A plan hold's final-state times ({@link planHoldFinalTimes}) under this store's margins. */
  planFinalTimes(record: Pick<PlanHoldRecord, 'expiresAt'>, finishedAt: number): { readonly finishedAt: number; readonly tombstoneUntil: number };
  /**
   * Seal a plan hold's stored request (its caller and the requester salt;
   * ADR-003 §5.3) under the active request key, with the associated data of
   * a request for `holdId` and `contentHash`. One seal from this copy's block.
   */
  sealRequest(holdId: string, contentHash: string, plaintext: Uint8Array): Promise<SealedBlob>;
  /**
   * The batch parts that settle one execution of a run (ADR-003 §5.4,
   * §5.10), read fresh; undefined when the hold has no such execution, or it
   * is no longer `running` or `uncertain` (a late result after something else
   * settled it), or it is `uncertain` already and this settlement, not a late
   * result, would mark it so again (19-FIX-duties I-2). See
   * {@link ExecutionSettlement}.
   */
  executionParts(input: ExecutionSettlement): Promise<ExecutionParts | undefined>;
  /**
   * Expire pending holds past their expiry; mark an `executing` hold whose
   * latest execution is past its deadline `uncertain` (the executing copy
   * died; ADR-003 §5.4); end a dead letter's retention (its request deleted,
   * the hold a tombstone; ADR-003 §5.10); delete results past retention and
   * tombstones past their end, each with its executions' operation records;
   * delete operation records past their retention and spent usage windows.
   * Never runs or settles anything. Reads `hold/` fresh (other copies'
   * batches first); `opts.fence` fences every commit.
   */
  sweep(opts?: SweepOptions): Promise<SweepReport>;
}

/**
 * Options of {@link HoldStore.sweep} (19-FIX-duties I-2).
 *
 * @since v2.0 (Phase 19)
 */
export interface SweepOptions {
  /**
   * The sweep duty's fence (plan 19-12; `DutyHandle.fence`), read before
   * each commit and added to its `expect`, so a copy that lost the duty
   * commits nothing. Once it reads null, or a commit is refused on it,
   * another copy holds the duty: the sweep stops there, and its report
   * counts what it did, with no error. Omitted: unfenced (one copy, or
   * `Gate.expireAtMark` at a clock reset, which runs before the duties
   * start).
   */
  readonly fence?: () => Readonly<Record<string, number>> | null;
  /**
   * Told when a commit is refused on the fence's key (carry 27, D-20-18;
   * `DutyHandle.fenceRefused`): the duty re-reads its epoch record at once,
   * so the next sweep carries a renewed fence, or the duty is given up.
   */
  readonly fenceRefused?: (fence: Readonly<Record<string, number>>) => void;
  /**
   * `Gate.expireAtMark` only: the old high-water mark of the clock reset under way. A hold whose `reset` it is was swept
   * and then lowered by a start that stopped half way, or by another copy: it is left alone (21C contracts §6.4).
   */
  readonly loweredFrom?: number;
}

/**
 * Which stored holds a read by ID can find, by their store keys: those named under the active content key, and those a
 * key change carried (19-15; ADR-004 decision 9, RT-16). Any other was final when its key was retired: nobody can read,
 * run or settle it, and the journal takes no change of it, only its deletion. A carried hold whose old key isn't loaded
 * counts too: it is found again once that key is.
 */
async function findableHolds(store: StateStore, ring: LoadedKeyRing): Promise<(key: string) => boolean> {
  const active = `hold/hmac-${DEFAULT_HASH_ALG}:${ring.active.id}:`;
  const carried = carriedIds((await store.get(CARRIED_KEY))?.value);
  return (key) => key.startsWith(active) || carried.has(key);
}

/**
 * Lower the stored answers at a clock reset (21C contracts §6.4), before any session: one that could be collected for
 * more than 24 hours after the request's time can be collected until then, so that it doesn't outlive its session. One
 * that had ended at the old mark doesn't come back: the sweep at that mark deleted it, and if it couldn't, this does.
 * One that this reset has lowered already only looks ended there; a later request with an earlier time lowers it again.
 * A hold that no read finds ({@link findableHolds}) is left alone: nobody can collect its answer.
 *
 * @since v2.0 (Phase 21)
 */
export async function lowerAnswers(store: StateStore, ring: LoadedKeyRing, { mark, to }: ClockLowering, guard: ResetGuard): Promise<void> {
  const last = to + RESULT_RETENTION_MS;
  const changes: Change[] = [];
  const findable = await findableHolds(store, ring);
  for await (const [key, { value, version }] of store.scan('hold/', { fresh: true })) {
    const hold = value as CallHoldRecord | PlanHoldRecord;
    if (hold.kind !== 'call' || hold.resultUntil === undefined || !findable(key)) continue;
    const result = await store.get(resultKeyOf(key));
    if (result === undefined) continue;
    if (hold.resultUntil <= mark && hold.reset !== mark) {
      changes.push({ expect: { [resultKeyOf(key)]: result.version }, put: { [resultKeyOf(key)]: null } });
    } else if (hold.resultUntil > last) {
      changes.push({ expect: { [key]: version }, put: { [key]: { ...hold, resultUntil: last, reset: mark } } });
    }
  }
  await writeAtReset(store, changes, guard);
}

/**
 * How one execution of a run ended (ADR-003 §5.4):
 *
 * - `completed` / `failed`: a result came back (`failed` only for a tool that
 *   declares `sideEffects: 'none'`, whose error or timeout changed nothing);
 *   the result is sealed and stored, capped at `heldResultBytes`;
 * - `uncertain`: the outcome is unknown (`errorClass`); the hold becomes a
 *   dead letter and keeps its sealed request until `deadLetterUntil`; a tool
 *   error result is stored for the operator (red team RT-13).
 *
 * Only the latest execution changes the hold's status and deletes its stored
 * request; a late result of an earlier one settles that execution alone
 * (red team RT-21). "Latest" leaves out executions that were never sent
 * ({@link decidingIndex}).
 *
 * **A run that was never sent** ({@link ExecutionSettlement.notSent}; 21B
 * contracts draft 3.4) is `failed` with `notSent`, and the hold follows the
 * execution before it that decides: `uncertain` again, with the same
 * `deadLetterUntil`, request and stored tool error; or final, as that
 * execution was settled or finished meanwhile, its request and stored tool
 * error deleted. With none, the hold is `failed` and keeps the run's text.
 *
 * **At most one `hold.uncertain` event per execution** (contracts draft
 * §4.3, [PUBLIC, STABLE]; 19-FIX-duties I-2). An execution is marked
 * `uncertain` once. After that (the sweep's `copy_died`, or the run's own
 * timeout), a tool error, late or not, is §4.3 (a): `errorClass` becomes
 * `tool_error`, the result is stored only for the hold's latest execution
 * whose dead letter hasn't expired (no `tombstoneUntil`), and one `uncertain`
 * record `<id>.late.uncertain` carries `hold.after_uncertain`; the hold's
 * status, its `deadLetterUntil` and the operation stay, and no event is
 * raised. Any other `uncertain` outcome (a handler timeout, a lost reply, a
 * second `copy_died`) writes nothing. A success, or a `sideEffects: 'none'`
 * tool's `failed`, settles the dead letter as before.
 *
 * **A result after an operator settled the execution** (§4.3 (b); ADR-003
 * §5.4; 18-12), late or not, under the decision ID `<id>.late`: evidence
 * only, a `completed` record with `hold.after_settled_done` or
 * `hold.after_settled_not_done`, the hold unchanged. A success after
 * `settled_not_done` contradicts the settlement: the execution becomes
 * `completed`, and for the hold's latest execution the hold too, its result
 * stored and its final times taken again; the evidence carries
 * `settlement.contradicted`, and the operation is charged again in the
 * windows it was first charged to (the runner's settlement). A non-answer
 * ({@link ExecutionSettlement.noAnswer}) writes nothing.
 *
 * A record under `<id>.late` whose evidence key is already written makes the
 * settlement a no-op.
 *
 * @since v2.0 (Phase 18)
 */
export interface ExecutionSettlement {
  readonly holdId: string;
  readonly executionId: string;
  readonly outcome: 'completed' | 'failed' | 'uncertain';
  readonly errorClass?: KnownExecutionErrorClass;
  readonly result?: CallToolResult;
  readonly decisionId: string;
  /** A result after the execution was marked uncertain. */
  readonly late: boolean;
  /**
   * The tool never answered (a handler timeout or a lost reply): any
   * `result` is MCPack's own text (a `sideEffects: 'none'` tool's failure).
   * After an operator's settlement such a settlement writes nothing (§4.3 (b)).
   */
  readonly noAnswer?: boolean;
  /** The run never left the gate (`outcome` is `failed`); `result` is then MCPack's text for a hold that was never sent. */
  readonly notSent?: true;
  /** With `notSent`: its start reached the disk after its durable wait timed out, so it was never started. */
  readonly startedLate?: true;
  readonly httpStatus?: number;
  readonly now: number;
  /** Dead-letter retention for an uncertain outcome (default: the store's `deadLetterMs` for the tool, else 7 days). */
  readonly deadLetterMs?: number;
  /**
   * The response hook hasn't checked `result` yet (21C contracts §1.4). If it would be stored for the agent to collect,
   * nothing is sealed or built: the parts are empty and say `unchecked`. Ask the hook, then ask again.
   */
  readonly unchecked?: boolean;
  /** What the hook found: on the `completed` record, the rules after the settlement's own (§5.1). */
  readonly found?: { readonly scores?: Readonly<Record<string, number>> | undefined; readonly rules?: readonly string[] | undefined } | undefined;
}

/**
 * Parts of one compare-and-set batch: versions expected, values put, and the
 * evidence records and outbox events written with them (D-18-08).
 *
 * @since v2.0 (Phase 18)
 */
export interface BatchParts {
  readonly expect: Readonly<Record<string, number>>;
  readonly put: Readonly<Record<string, unknown>>;
  readonly evidence: readonly EvidenceRecord[];
  readonly events: readonly HoldEvent[];
}

/**
 * An execution's settlement: `collectable` when it stores the tool's answer for the agent to collect, `unchecked` when it
 * would and the answer isn't checked yet ({@link ExecutionSettlement.unchecked}).
 *
 * @since v2.0 (Phase 21)
 */
export interface ExecutionParts extends BatchParts {
  readonly collectable?: true;
  readonly unchecked?: true;
}

/** What one sweep did; `errors` counts records it skipped after a failure. */
export interface SweepReport {
  readonly expired: number;
  /** Executing holds past their latest execution's deadline, marked uncertain (the executing copy died). */
  readonly uncertain: number;
  /** Dead letters whose retention ended unsettled: their sealed request deleted, the hold a tombstone (18-12). */
  readonly deadLetters: number;
  readonly results: number;
  readonly tombstones: number;
  /** Operation records deleted past their retention. */
  readonly operations: number;
  /** Usage-window and rolling-cap records deleted once every bucket left the window. */
  readonly windows: number;
  readonly errors: number;
}

/** What expiring a pending hold puts in a batch. */
export interface ExpireParts {
  readonly expect: Readonly<Record<string, number>>;
  readonly put: Readonly<Record<string, unknown>>;
  readonly evidence: CallerEvidenceRecord;
  readonly event: ReturnType<typeof buildHoldEvent>;
}

/** A plan hold as read: its store key and version, and the record. */
export interface ReadPlanHold {
  readonly key: string;
  readonly version: number;
  readonly record: PlanHoldRecord;
}

/**
 * A finished plan hold's times (review round 1): when it ended, and the end of
 * its tombstone, by the rule call holds follow (ADR-003 §5.5, decision 5):
 * the later of `retentionMs` after it ended and its plan's expiry (the plan
 * hold's own `expiresAt`) plus `marginMs`, by default 24 h each. Until then a
 * decision gets `already_decided`; after it the hold ID is unknown.
 *
 * @since v2.0 (Phase 18)
 */
export function planHoldFinalTimes(
  record: Pick<PlanHoldRecord, 'expiresAt'>,
  finishedAt: number,
  retentionMs: number,
  marginMs: number,
): { readonly finishedAt: number; readonly tombstoneUntil: number } {
  const { tombstoneUntil } = finalTimes({ planExpiresAt: record.expiresAt, expiresAt: record.expiresAt }, finishedAt, retentionMs, marginMs);
  return { finishedAt, tombstoneUntil };
}

/** Final-state times: result retention, then the tombstone (ADR-003 §5.5). */
export function finalTimes(
  record: Pick<CallHoldRecord, 'planExpiresAt' | 'expiresAt'>,
  finishedAt: number,
  retentionMs: number,
  marginMs: number,
): { readonly finishedAt: number; readonly resultUntil: number; readonly tombstoneUntil: number } {
  const resultUntil = finishedAt + retentionMs;
  const tombstoneUntil = Math.max(resultUntil, (record.planExpiresAt ?? record.expiresAt) + marginMs);
  return { finishedAt, resultUntil, tombstoneUntil };
}

const eventId = (): string => `evt_${randomBytes(16).toString('base64url')}`;

/** What a hold becomes when a run of this outcome decides it. Never `running` here: a hold is run again only once its deciding run is `uncertain`. */
const statusAfter = (outcome: StoredExecution['outcome']): 'completed' | 'failed' | 'uncertain' | 'not_done' =>
  outcome === 'settled_done' ? 'completed' : outcome === 'settled_not_done' ? 'not_done' : outcome === 'running' ? 'uncertain' : outcome;

/**
 * Build the hold store.
 *
 * @since v2.0 (Phase 18)
 */
export function createHoldStore(opts: HoldStoreOptions): HoldStore {
  const { store } = opts;
  const clock = opts.now ?? ((): number => Date.now());
  const retention = opts.resultRetentionMs ?? RESULT_RETENTION_MS;
  const margin = opts.tombstoneMarginMs ?? TOMBSTONE_MARGIN_MS;
  const blockSize = opts.sealBlock ?? SEAL_BLOCK;
  const counter = new SealCounter(stateSealCounterStore(store), opts.sealCounter);
  let block: SealBlock | undefined;
  let ownPrincipalRing: LoadedKeyRing | undefined;
  const principalKey = (): LoadedKeyRing => opts.principalKey?.() ?? (ownPrincipalRing ??= ephemeralKeyRing());

  const readByKey = async (key: string, o: ReadOptions = {}): Promise<ReadHold | undefined> => {
    const found = await store.get<CallHoldRecord | { readonly kind: 'plan' }>(key, o);
    if (found === undefined || found.value.kind !== 'call') return undefined;
    return { key, version: found.version, record: found.value as CallHoldRecord };
  };

  /** One counter reservation at a time per copy, so concurrent holds share a block instead of contending. */
  let refill: Promise<void> | undefined;
  const reserveBlock = async (key: LoadedKey, count: number): Promise<void> => {
    try {
      block = await counter.reserve(key, Math.max(blockSize, count));
    } catch (error) {
      if (!(error instanceof SealLimitError) || count >= blockSize) throw error;
      // Fewer than a block left: take exactly what this hold needs.
      block = await counter.reserve(key, count);
    }
  };
  const takeSeals = async (count: number): Promise<SealBlock> => {
    for (;;) {
      const key = opts.requestKey().active;
      const current = block;
      if (current !== undefined && current.keyId === key.id && current.checkValue === key.checkValue && current.remaining >= count) {
        return current.split(count);
      }
      if (refill === undefined) {
        refill = reserveBlock(key, count).finally(() => {
          refill = undefined;
        });
      }
      await refill;
    }
  };

  const idAd = (key: string, record: { readonly contentHash: string }): Uint8Array =>
    sealAd('request', `id:${key}`, record.contentHash);

  const holdIdOf: HoldStore['holdIdOf'] = (key, record) => {
    if (record.sealedId === undefined) throw new Error('MCPack: this hold keeps no sealed ID.');
    return Buffer.from(open(opts.requestKey(), record.sealedId, idAd(key, record))).toString('utf8');
  };

  const evidenceFor = (
    holdId: string,
    record: CallHoldRecord,
    phase: 'completed' | 'expired' | 'uncertain' | 'dead_letter',
    decisionId: string,
    now: number,
    rule: string,
    also: readonly string[] = [],
    toolError = false,
    scores?: Readonly<Record<string, number>>,
  ): CallerEvidenceRecord =>
    buildCallerEvidence({
      ts: now,
      phase,
      decisionId: `${decisionId}.${phase}`,
      // The hold keeps the caller's keyed digest and role, as every evidence record about it carries them.
      ...recordedCaller(principalKey(), record.principalKey, [rule, ...also]),
      role: record.callerRole ?? null,
      ...toolRefOf(opts.contentKey(), record.tool),
      argHash: fittingArgHash(opts.contentKey(), record.contentHash, DEFAULT_HASH_ALG),
      outcome: phase === 'expired' || phase === 'dead_letter' ? 'deny' : 'allow',
      ...(scores === undefined ? {} : { scores }),
      planId: record.planId,
      holdId,
      policyHash: record.policyHash,
      // The hold's own facts; the evidence profile decides whether they are written (19-05).
      facts: record.facts,
      // The tool's own error answer (contracts draft §5.4); only ever `true`, and only on `completed`.
      ...(toolError && phase === 'completed' ? { toolError: true as const } : {}),
    });

  /**
   * A result sealed for a hold: under a seal accounted for at its creation,
   * unless the request key has changed since (another ID, or other bytes under
   * the same ID: its check value), which takes a fresh seal (R1-C-5).
   */
  const sealResult = async (
    holdId: string,
    record: CallHoldRecord,
    result: CallToolResult,
  ): Promise<{ readonly stored: StoredResult; readonly resultSeals: number }> => {
    const cut = truncateResult(result);
    const active = opts.requestKey().active;
    const own = record.sealKeyId === active.id && record.sealKeyCheck === active.checkValue && record.resultSeals > 0;
    const seals = own ? counter.carried(active, 1) : await takeSeals(1);
    const sealed = seal(opts.requestKey(), utf8(JSON.stringify(cut.result)), sealAd('result', holdId, record.contentHash), seals);
    return { stored: { sealed, truncated: cut.truncated, bytes: cut.bytes }, resultSeals: own ? record.resultSeals - 1 : record.resultSeals };
  };

  /**
   * A hold by its ID: under the active content key, else, for a dead letter a
   * content-key switch carried (19-15; ADR-004 decision 9, RT-16), under the
   * retired key it was made under. Only carried holds are found that way ({@link findableHolds}).
   */
  const readById = async (holdId: string, o?: ReadOptions): Promise<ReadHold | undefined> => {
    const ring = opts.contentKey();
    const found = await readByKey(holdKeyOf(ring, holdId), o);
    if (found !== undefined || ring.retired.length === 0) return found;
    const findable = await findableHolds(store, ring);
    for (const retired of ring.retired) {
      const key = holdKeyOf(retiredRing(ring, retired.id)!, holdId);
      if (findable(key)) return readByKey(key, o);
    }
    return undefined;
  };

  const executionParts: HoldStore['executionParts'] = async (input) => {
    const { holdId, executionId, outcome, now } = input;
    const hold = await readById(holdId, { fresh: true });
    if (hold === undefined) return undefined;
    const { key, version, record } = hold;
    const at = record.executions.findIndex((e) => e.id === executionId);
    const execution = record.executions[at];
    if (execution === undefined) return undefined;
    const latest = at === decidingIndex(record.executions);
    const errorRule = input.errorClass === undefined ? [] : [`hold.${input.errorClass}`];
    // By origin (§5.4): the tool answered with an error, never a failure MCPack made itself (`noAnswer`).
    const toolError = input.noAnswer !== true && input.result?.isError === true;
    const earlier = latest ? [] : ['hold.earlier_execution'];
    const settledFirst = execution.outcome === 'settled_done' || execution.outcome === 'settled_not_done';
    const afterUncertain = execution.outcome === 'uncertain' && outcome === 'uncertain';
    // §4.3: a result after an operator's settlement, or after uncertain, is recorded under `<id>.late` whether or
    // not it came after the run's own timeout, so never under the first record's `<id>.<phase>`.
    const evidenceId = input.late || settledFirst || afterUncertain ? `${input.decisionId}.late` : input.decisionId;
    /**
     * A record under `<id>.late` already written (the hold was just read fresh): this settlement is a no-op, not an
     * error. Each execution gets one tool answer, so this is a retry after a conflict on the record's key.
     */
    const written = async (evidence: CallerEvidenceRecord): Promise<boolean> => (await store.get(evidenceKey(evidence))) !== undefined;
    let contradicted = false;
    if (settledFirst) {
      // §4.3 (b): an operator settled it first (18-12). The same whether it came late or not; only a
      // non-answer (a handler timeout or a lost reply) writes nothing.
      if (input.noAnswer === true || input.result === undefined) return undefined;
      contradicted = execution.outcome === 'settled_not_done' && outcome === 'completed';
      if (!contradicted) {
        // Evidence only: one completed record; the execution, the hold and the operation stay as settled.
        const evidence = evidenceFor(holdId, record, 'completed', evidenceId, now, `hold.${outcome}`, [...errorRule, `hold.after_${execution.outcome}`, ...earlier], toolError);
        if (await written(evidence)) return undefined;
        return { expect: { [key]: version }, put: {}, evidence: [evidence], events: [] };
      }
      // A success after "not done" contradicts it: the full settlement below (RD-13).
    } else if (execution.outcome !== 'running' && execution.outcome !== 'uncertain') {
      return undefined;
    } else if (afterUncertain) {
      // At most one hold.uncertain event per execution (§4.3; I-2). A handler timeout, a lost reply or a second
      // sweeping copy adds nothing.
      if (input.errorClass !== 'tool_error') return undefined;
      // §4.3 (a), late or not: the tool's error is kept on the execution, and the result stored only for the
      // latest execution whose dead letter hasn't expired (the sweep deleted the request and result then). The
      // hold's status, its deadLetterUntil and the operation stay; no event; one uncertain record.
      const evidence = evidenceFor(holdId, record, 'uncertain', evidenceId, now, 'hold.uncertain', [...errorRule, 'hold.after_uncertain', ...earlier]);
      if (await written(evidence)) return undefined;
      let next: CallHoldRecord = { ...record, executions: record.executions.map((e, i) => (i === at ? { ...e, errorClass: 'tool_error' } : e)) };
      const put: Record<string, unknown> = {};
      if (latest && record.tombstoneUntil === undefined && input.result !== undefined) {
        const sealed = await sealResult(holdId, record, input.result);
        next = { ...next, resultSeals: sealed.resultSeals };
        put[resultKeyOf(key)] = sealed.stored;
      }
      put[key] = next;
      return { expect: { [key]: version }, put, evidence: [evidence], events: [] };
    }
    const settled: StoredExecution = {
      ...execution,
      outcome,
      ...(input.errorClass === undefined ? {} : { errorClass: input.errorClass }),
      ...(outcome === 'uncertain' ? {} : { finishedAt: now }),
      ...(input.notSent === true ? { notSent: true as const } : {}),
      ...(input.httpStatus === undefined ? {} : { httpStatus: input.httpStatus }),
    };
    const executions = record.executions.map((e, i) => (i === at ? settled : e));
    let next: CallHoldRecord = { ...record, executions };
    const put: Record<string, unknown> = {};
    const events: HoldEvent[] = [];
    // The tool's own answer, stored for the agent: checked before it is sealed (21C contracts §1.4).
    const collectable = latest && outcome !== 'uncertain' && input.noAnswer !== true && input.result !== undefined;
    if (collectable && input.unchecked === true) return { expect: {}, put, evidence: [], events, unchecked: true };
    if (latest) {
      // Never sent: the hold goes back to the run before it that decides, if there is one (21B draft 3.4).
      const earlierRun = input.notSent === true ? executions[decidingIndex(executions)] : undefined;
      const status = earlierRun === undefined ? outcome : statusAfter(earlierRun.outcome);
      if (earlierRun !== undefined && status === 'uncertain') {
        // A dead letter again, exactly as that run left it: its retention, its request and its stored tool error.
        next = { ...next, status };
      } else if (status === 'uncertain') {
        // A dead letter: the sealed request stays for the operator (ADR-003 §5.10).
        const keep = input.deadLetterMs ?? opts.deadLetterMs?.(record.tool) ?? DEAD_LETTER_RETENTION_MS;
        next = { ...next, status: 'uncertain', deadLetterUntil: now + keep };
      } else {
        next = { ...next, status, ...finalTimes(record, now, retention, margin) };
        put[requestKeyOf(key)] = null;
        if (earlierRun !== undefined) put[resultKeyOf(key)] = null;
      }
      // The result write is the latest execution's alone, so an earlier one's never overwrites it (§4.3). A
      // contradicted success (§4.3 (b)) finalises the hold again just above, so its result gets a fresh resultUntil
      // and the sweep deletes it on time; once the hold is past its tombstone there is no hold to write to.
      if (input.result !== undefined && earlierRun === undefined) {
        const sealed = await sealResult(holdId, record, input.result);
        next = { ...next, resultSeals: sealed.resultSeals };
        put[resultKeyOf(key)] = sealed.stored;
      }
      // At most one hold.uncertain event per execution: a run already marked `copy_died` has raised its own.
      if (status !== 'uncertain' || execution.outcome === 'running') {
        events.push(
          buildHoldEvent({
            eventId: eventId(),
            type: status === 'uncertain' ? 'hold.uncertain' : 'hold.completed',
            holdId,
            kind: 'call',
            status,
            approverRole: record.approverRole,
            at: now,
          }),
        );
      }
    }
    put[key] = next;
    const phase = outcome === 'uncertain' ? 'uncertain' : 'completed';
    const { found } = input;
    const settledRecord = evidenceFor(
      holdId,
      record,
      phase,
      evidenceId,
      now,
      `hold.${outcome}`,
      [
        ...errorRule,
        ...(input.notSent === true ? ['call.not_sent'] : []),
        ...(input.startedLate === true ? ['journal.durable_timeout'] : []),
        // A late success after an operator settled it as not done (ADR-003 §5.4; RD-13).
        ...(contradicted ? ['settlement.contradicted'] : []),
        ...earlier,
        ...(found?.rules ?? []),
      ],
      toolError,
      found?.scores,
    );
    return {
      expect: { [key]: version },
      put,
      // With what the hook found it is fitted to the record limit: a settlement is never refused for its size (§5.1).
      evidence: [found === undefined ? settledRecord : fitRecord(store, settledRecord, 'denied').record],
      events,
      ...(collectable ? { collectable } : {}),
    };
  };

  const planFinalTimes: HoldStore['planFinalTimes'] = (record, finishedAt) => planHoldFinalTimes(record, finishedAt, retention, margin);

  /** What an ended hold keeps of the reason: only a changed upstream is shown to people (its text and its view). */
  const refusalOf = (reason: EndReason | undefined): { readonly refusal?: 'upstream_changed' } => (reason === 'upstream_changed' ? { refusal: reason } : {});

  const planExpireParts: HoldStore['planExpireParts'] = (holdId, hold, now, decisionId, reason) => {
    const { key, version, record } = hold;
    const next: PlanHoldRecord = { ...record, status: 'expired', ...refusalOf(reason), ...planFinalTimes(record, now) };
    return {
      expect: { [key]: version },
      put: { [key]: next, [requestKeyOf(key)]: null },
      evidence: [
        buildCallerEvidence({
          ts: now,
          phase: 'expired',
          decisionId: `${decisionId}.expired`,
          ...recordedCaller(principalKey(), record.principalKey, [reason === undefined ? 'hold.expired' : reason === 'legacy' ? 'plan.legacy' : 'plan.upstream_changed']),
          role: record.callerRole ?? null,
          tool: record.tool,
          argHash: fittingArgHash(opts.contentKey(), record.contentHash, DEFAULT_HASH_ALG),
          outcome: 'deny',
          planId: record.planId,
          holdId,
          policyHash: record.policyHash,
          facts: null,
        }),
      ],
      events: [
        planHoldEvent(
          { eventId: eventId(), type: 'hold.expired', holdId, status: 'expired', approverRole: record.approverRole, at: now },
          record.approverRoles,
        ),
      ],
    };
  };

  const expireParts: HoldStore['expireParts'] = (holdId, hold, now, decisionId, reason) => {
    const { key, version, record } = hold;
    const next: CallHoldRecord = { ...record, status: 'expired', ...refusalOf(reason), ...finalTimes(record, now, retention, margin) };
    const rule = reason === undefined ? 'hold.expired' : reason === 'legacy' ? 'hold.legacy' : 'hold.upstream_changed';
    return {
      expect: { [key]: version },
      put: { [key]: next, [requestKeyOf(key)]: null },
      evidence: evidenceFor(holdId, record, 'expired', decisionId, now, rule),
      event: buildHoldEvent({
        eventId: eventId(),
        type: 'hold.expired',
        holdId,
        kind: 'call',
        status: 'expired',
        approverRole: record.approverRole,
        at: now,
      }),
    };
  };

  return {
    store,
    contentKey: () => opts.contentKey(),
    principalKey,
    requestKey: () => opts.requestKey(),
    now: clock,
    resultRetentionMs: retention,
    tombstoneMarginMs: margin,
    read: (holdId, o) => readById(holdId, o),
    readByKey,
    takeSeals,
    holdIdOf,

    async readResult(holdId, hold) {
      const found = await store.get<StoredResult>(resultKeyOf(hold.key));
      if (found === undefined) return undefined;
      const plain = open(opts.requestKey(), found.value.sealed, sealAd('result', holdId, hold.record.contentHash));
      return JSON.parse(Buffer.from(plain).toString('utf8')) as CallToolResult;
    },

    async recordResult({ holdId, result, status, decisionId }) {
      const hold = await readById(holdId, { fresh: true });
      if (hold === undefined || (hold.record.status !== 'executing' && hold.record.status !== 'uncertain')) return false;
      const { key, version, record } = hold;
      const now = clock();
      const sealed = await sealResult(holdId, record, result);
      const next: CallHoldRecord = {
        ...record,
        status,
        resultSeals: sealed.resultSeals,
        ...finalTimes(record, now, retention, margin),
      };
      const stored = sealed.stored;
      const committed = await store.commit(
        withRecords(
          { expect: { [key]: version }, put: { [key]: next, [resultKeyOf(key)]: stored, [requestKeyOf(key)]: null } },
          {
            evidence: [evidenceFor(holdId, record, 'completed', decisionId, now, `hold.${status}`)],
            events: [
              buildHoldEvent({
                eventId: eventId(),
                type: 'hold.completed',
                holdId,
                kind: 'call',
                status,
                approverRole: record.approverRole,
                at: now,
              }),
            ],
          },
        ),
      );
      return committed.ok;
    },

    expireParts,
    planExpireParts,
    planFinalTimes,
    executionParts,

    async sealRequest(holdId, contentHash, plaintext) {
      const seals = await takeSeals(1);
      return seal(opts.requestKey(), plaintext, sealAd('request', holdId, contentHash), seals);
    },

    async sweep(sweepOpts = {}) {
      const now = clock();
      let expired = 0;
      let uncertain = 0;
      let deadLetters = 0;
      let results = 0;
      let tombstones = 0;
      let operations = 0;
      let windows = 0;
      let errors = 0;
      /** Set once another copy holds the sweep duty: nothing more is committed. */
      let lost = false;
      /**
       * One commit with the duty's fence in its `expect` (I-2): whether it was made. A null fence, or a commit refused
       * on it, means another copy holds the duty now: the sweep stops, which is no error.
       */
      const commit = async (batch: CommitBatch): Promise<boolean> => {
        const fence = sweepOpts.fence === undefined ? {} : sweepOpts.fence();
        if (fence === null) {
          lost = true;
          return false;
        }
        const done = await store.commit({ ...batch, expect: { ...fence, ...batch.expect } });
        if (!done.ok && Object.keys(fence).some((key) => done.conflict === `version:${key}`)) {
          lost = true;
          sweepOpts.fenceRefused?.(fence);
        }
        return done.ok;
      };
      /** Each item in turn, until the duty is lost; a failure (an unreadable sealed ID, a store error) skips the item and is counted. */
      const each = async <T>(items: readonly T[], one: (item: T) => Promise<void>): Promise<void> => {
        for (const item of items) {
          if (lost) return;
          try {
            await one(item);
          } catch {
            errors += 1;
          }
        }
      };
      const found: [string, number, CallHoldRecord][] = [];
      const planHolds: [string, number, PlanHoldRecord][] = [];
      // Fresh (I-2): what another copy changed is seen before anything is decided from it.
      for await (const [key, entry] of store.scan('hold/', { fresh: true })) {
        const value = entry.value as CallHoldRecord | PlanHoldRecord;
        if (value.kind !== 'call') planHolds.push([key, entry.version, value]);
        else if (value.reset === undefined || value.reset !== sweepOpts.loweredFrom) found.push([key, entry.version, value]);
      }
      /** One call hold. */
      const one = async (key: string, version: number, record: CallHoldRecord): Promise<void> => {
        if (record.status === 'pending') {
          if (now < record.expiresAt) return;
          const holdId = holdIdOf(key, record);
          const parts = expireParts(holdId, { key, version, record }, now, `swp_${randomBytes(16).toString('base64url')}`);
          const dedupe = await store.get<DedupeEntry>(record.dedupeKey);
          const put: Record<string, unknown> = { ...parts.put };
          const expect: Record<string, number> = { ...parts.expect };
          if (dedupe?.value.holdKey === key) {
            put[record.dedupeKey] = null;
            expect[record.dedupeKey] = dedupe.version;
          }
          if (await commit(withRecords({ expect, put }, { evidence: [parts.evidence], events: [parts.event] }))) expired += 1;
          return;
        }
        const latest = record.executions[decidingIndex(record.executions)];
        if (record.status === 'executing' && latest?.outcome === 'running') {
          // The executing copy marks its run uncertain at the handler timeout; past the
          // deadline, that copy died: the sweep marks it, and never runs it again (ADR-003 §5.4).
          if (now < latest.deadline) return;
          const parts = await executionParts({
            holdId: holdIdOf(key, record),
            executionId: latest.id,
            outcome: 'uncertain',
            errorClass: 'copy_died',
            decisionId: `swp_${randomBytes(16).toString('base64url')}`,
            late: false,
            now,
          });
          if (parts !== undefined && (await commit(withRecords({ expect: parts.expect, put: parts.put }, parts)))) uncertain += 1;
          return;
        }
        if (record.status === 'uncertain' && record.tombstoneUntil === undefined) {
          // A dead letter keeps its request until its retention ends; then one batch deletes the
          // request and any error result kept for the operator, and records it. The hold stays
          // uncertain, a tombstone that can still be settled (ADR-003 §5.10). Nothing runs.
          if (now < (record.deadLetterUntil ?? Number.POSITIVE_INFINITY)) return;
          const holdId = holdIdOf(key, record);
          const next: CallHoldRecord = { ...record, tombstoneUntil: finalTimes(record, now, retention, margin).tombstoneUntil };
          const ok = await commit(
            withRecords(
              { expect: { [key]: version }, put: { [key]: next, [requestKeyOf(key)]: null, [resultKeyOf(key)]: null } },
              { evidence: [evidenceFor(holdId, record, 'dead_letter', `swp_${randomBytes(16).toString('base64url')}`, now, 'dead_letter.retention_ended')] },
            ),
          );
          if (ok) deadLetters += 1;
          return;
        }
        if (record.tombstoneUntil !== undefined && now >= record.tombstoneUntil) {
          // The hold goes with everything it owns: its request, result, grant, the dead-letter
          // actions, and its executions' operation records (kept as long as the hold, 18-12).
          const put: Record<string, unknown> = {
            [key]: null,
            [resultKeyOf(key)]: null,
            [requestKeyOf(key)]: null,
            [grantKeyOf(key, 0)]: null,
            [actionKeyOf(key)]: null,
          };
          for (const execution of record.executions) put[execution.opKey] = null;
          if (await commit({ expect: { [key]: version }, put })) tombstones += 1;
          return;
        }
        if (record.resultUntil !== undefined && now >= record.resultUntil) {
          const result = await store.get(resultKeyOf(key));
          if (result === undefined) return;
          if (await commit({ expect: { [resultKeyOf(key)]: result.version }, put: { [resultKeyOf(key)]: null } })) results += 1;
        }
      };
      await each(found, ([key, version, record]) => one(key, version, record));
      /** One plan hold: expire it past its expiry, or delete it, its request and its grants past its tombstone. */
      const onePlan = async (key: string, version: number, record: PlanHoldRecord): Promise<void> => {
        if (record.status === 'pending') {
          if (now < record.expiresAt) return;
          const parts = planExpireParts(holdIdOf(key, record), { key, version, record }, now, `swp_${randomBytes(16).toString('base64url')}`);
          if (await commit(withRecords({ expect: parts.expect, put: parts.put }, parts))) expired += 1;
          return;
        }
        if (record.tombstoneUntil === undefined || now < record.tombstoneUntil) return;
        const put: Record<string, unknown> = { [key]: null, [requestKeyOf(key)]: null };
        for (let i = 0; i < record.approverRoles.length; i += 1) put[grantKeyOf(key, i)] = null;
        if (await commit({ expect: { [key]: version }, put })) tombstones += 1;
      };
      await each(planHolds, ([key, version, record]) => onePlan(key, version, record));

      // Operation records past their retention, and spent usage windows (D-18-44).
      // Each delete expects the version read, so a record changed meanwhile stays.
      const remove = (key: string, version: number): Promise<boolean> => commit({ expect: { [key]: version }, put: { [key]: null } });
      const stale: [string, number][] = [];
      for await (const [key, entry] of store.scan('op/')) {
        const keepUntil = (entry.value as Partial<OperationRecord>).keepUntil;
        if (typeof keepUntil === 'number' && now >= keepUntil) stale.push([key, entry.version]);
      }
      await each(stale, async ([key, version]) => {
        if (await remove(key, version)) operations += 1;
      });
      const spent: [string, number][] = [];
      for (const prefix of ['usage/', 'rolling/']) {
        for await (const [key, entry] of store.scan(prefix)) {
          if (isSpent(entry.value as WindowRecord, now)) spent.push([key, entry.version]);
        }
      }
      await each(spent, async ([key, version]) => {
        if (await remove(key, version)) windows += 1;
      });
      return { expired, uncertain, deadLetters, results, tombstones, operations, windows, errors };
    },
  };
}

/** One definition with 18-08's plan holds: the hold ID prefix and the hold's store key. */
export { HOLD_ID_PREFIX, holdKeyOf, sealCounterKey };
