/**
 * The approval queue (ADR-004 `ApprovalQueue`, decision 6; ADR-003 §5.2,
 * §5.4, §5.6): the in-process contract an approver API (18-13) and any
 * embedding application decide holds through. Never exposed over MCP.
 *
 * `decide(approver, holdId, request)`:
 *
 * - **The clock alarm** (D-18-51): while the gate clock's alarm is active,
 *   every decision and dead-letter action is refused with `clock_unavailable`
 *   before the hold is read (one `approval` or `dead_letter` record, as for
 *   any refusal); the hold stays pending and nothing runs.
 * - **Rule AR** (`src/approvals/rule-ar.ts`) on the hold read fresh. A hold
 *   that doesn't exist, is past its tombstone, or that this approver may not
 *   decide reads as `not_found`. Every refused attempt writes an `approval`
 *   evidence record naming the approver by keyed digest and the rule.
 * - **Only from what is on disk** (`src/approvals/on-disk.ts`): a repeat's
 *   status and `already_decided` wait for the batch they were read from, and
 *   `expired` for the batch that ends the hold. Each wait is at most the
 *   durable wait, then the answer is `journal_unavailable`.
 * - **A call hold, denied:** `denied` in one batch with the `approval` record
 *   and a `hold.decided` event; the stored request and the dedupe entry are
 *   deleted; nothing runs. It keeps counting toward the caller's pending
 *   holds until its original end (D-18-49).
 * - **A call hold, approved:** the run on approval (`src/approvals/run.ts`).
 *   The decision's own parts go into the run's start batch, or into the
 *   batch that refuses the run: the grant (`ApprovalGrant`, recorded once),
 *   the `approval` record carrying the attestation unchanged and the
 *   `actionDigest` of the {@link SignedAction}, the dedupe entry's deletion,
 *   and the hold's release from the caller's pending-hold count (D-18-49).
 *   The answer comes once the batch is durable: `executing`, or `refused`
 *   with its reason; the run's outcome arrives through the check-back and
 *   events.
 * - **A plan hold** (D-18-42): every distinct approver role of its held tools
 *   must approve (AND). Each role's approval is recorded on the hold with its
 *   own grant; the last one approves the plan, in a batch whose `notAfter` is
 *   the plan's expiry (L-13), and releases the hold from the pending-hold
 *   count (D-18-49). A denial by any required role denies the hold and
 *   closes the plan.
 * - **Dead letters** (18-12; `deadLetters`, `deadLetter`, `act`): uncertain
 *   runs, listed, read and settled or re-dispatched by an operator with the
 *   tool's dead-letter role, under the same rule AR
 *   (`src/approvals/dead-letter.ts`).
 * - **Views** (18-13; `list`, `get`): holds as an approver sees them
 *   (`HoldView`, `src/approver/hold-view.ts`), only those in the approver's
 *   tenant that the approver's role may decide (rule AR rules 1 to 3); every
 *   other hold reads as unknown. No evidence is written for a read. They show
 *   the last state on disk, never one that is only queued. What another copy
 *   appended is flushed first; when that fails or takes longer than the
 *   durable wait, the view rejects.
 *
 * Nothing the agent sends can reach any of this.
 *
 * @since v2.0 (Phase 18)
 */
import { randomBytes } from 'node:crypto';
import type { Principal } from '../contracts.js';
import type { Digest, KeyedDigest } from '../crypto/digest.js';
import { alternatesOf, finalTimes, grantKeyOf, holdKeyOf, requestKeyOf } from '../holds/hold-store.js';
import type {
  BatchParts,
  CallHoldRecord,
  DedupeEntry,
  HoldRefusal,
  HoldStore,
  ReadHold,
  RecordedDecision,
} from '../holds/hold-store.js';
import { isUsablePrincipal, principalAtEntry } from '../identity/resolver.js';
import type { LoadedKeyRing } from '../keys/provider.js';
import type { UpstreamBinding } from '../manifest/fingerprint.js';
import { releaseHold } from '../plans/admission.js';
import type { UserAdmission } from '../plans/admission.js';
import { admissionKeyOfPerson, planHoldEvent, principalDigest, recordedCaller } from '../plans/plan-store.js';
import type { PlanHoldRecord, PlanRecord } from '../plans/plan-store.js';
import { newDecisionId } from '../pipeline/refusals.js';
import { decisionUnavailable, rejectionConflict } from '../evidence/buffer.js';
import { buildCallerEvidence, buildHoldEvent, takesEvidence, toolRefOf, UNCHAINED, withRecords } from '../state/records.js';
import type { ApprovalEvidence, CommitBatch, EvidenceRecord, HoldEvent, HoldStatus, ReadOptions, StateStore } from '../state/store.js';
import type { Quotas } from '../pipeline/reserve.js';
import type { NormalisedRulebook } from '../rulebook/types.js';
import { callerStatusFor } from './caller-status.js';
import type { CallerStatusAsk, CallerStatusCheck } from './caller-status.js';
import { createDeadLetters } from './dead-letter.js';
import type { DeadLetterAction, DeadLetterActionResponse, DeadLetterView, ProofVerifier } from './dead-letter.js';
import { VIEW_READS_AGAIN, whetherOnDisk } from './on-disk.js';
import { actorRules, approverKeyOf, attestationRefusal, ruleAR } from './rule-ar.js';
import type { ApprovalDecisionRequest, ApprovalRefusal, DecidableHold, KnownApprovalRefusal } from './rule-ar.js';
import { finalRules } from './run.js';
import type { Runner } from './run.js';
import { actionDigestOf, signedAction } from './statement.js';
import { readHoldView } from '../approver/hold-view.js';
import type { HoldView, ViewedHold } from '../approver/hold-view.js';

/**
 * The answer to a decision (ADR-004 `ApprovalDecisionResponse`). `ok: true`
 * means the decision was recorded: after an approval, `status` is
 * `executing`, or `refused` with `refusal` when a check at run time failed,
 * or `approved` for a plan hold (`pending` while other required roles have
 * yet to approve it, D-18-42).
 *
 * @since v2.0 (Phase 18)
 */
export type ApprovalDecisionResponse =
  | { readonly ok: true; readonly status: HoldStatus; readonly refusal?: HoldRefusal }
  | { readonly ok: false; readonly reason: ApprovalRefusal };

/**
 * ADR-004 `ApprovalGrant`: single use, recorded in the batch that starts the
 * run or refuses it (or approves the plan), bound to the approver, the
 * caller, the hold, the keyed content hash, the plan and the policy. The gate
 * builds it; callers of the queue never do. `planId` is null for a hold on a
 * tool that needs no plan.
 *
 * @since v2.0 (Phase 18)
 */
export interface ApprovalGrant extends ApprovalEvidence {
  readonly holdId: string;
  readonly principalKey: string;
  readonly contentHash: KeyedDigest;
  readonly planId: string | null;
  readonly policyHash: Digest;
  readonly grantedAt: number;
}

/**
 * The in-process approval contract (ADR-004 `ApprovalQueue`), on the MCPack
 * handle (`handle.approvals`) and behind the approver API; never exposed over
 * MCP. `approver` and `operator` are verified principals from the identity
 * resolver with endpoint `'approver'`. 18-11 shipped `decide`, 18-12 the
 * dead-letter methods (`src/approvals/dead-letter.ts`) and 18-13 `list` and
 * `get` (`HoldView`).
 *
 * @since v2.0 (Phase 18)
 */
export interface ApprovalQueue {
  /**
   * Holds in the approver's tenant that the approver's role may decide, in
   * pages (default 50, at most 100); `next` is the cursor of the next page.
   * `status` keeps only holds in that status (a `HoldStatus`; anything else
   * is a `TypeError`); without it, every hold until its tombstone ends.
   */
  list(
    approver: Principal,
    filter?: { readonly status?: HoldStatus; readonly cursor?: string; readonly limit?: number },
  ): Promise<{ readonly holds: readonly HoldView[]; readonly next?: string }>;
  /** One hold as this approver sees it; undefined to anyone who may not decide it, as for an unknown hold. */
  get(approver: Principal, holdId: string): Promise<HoldView | undefined>;
  decide(approver: Principal, holdId: string, request: ApprovalDecisionRequest): Promise<ApprovalDecisionResponse>;
  /**
   * Uncertain holds in the operator's tenant that the operator's role (the
   * tool's dead-letter or override role) may act on, in pages (default 50,
   * at most 100); `next` is the cursor of the next page.
   */
  deadLetters(
    operator: Principal,
    filter?: { readonly cursor?: string; readonly limit?: number },
  ): Promise<{ readonly items: readonly DeadLetterView[]; readonly next?: string }>;
  /** One hold that is or was a dead letter, until its tombstone ends; undefined to anyone who may not see it. */
  deadLetter(operator: Principal, holdId: string): Promise<DeadLetterView | undefined>;
  /** Settle a dead letter as done or not done, or re-dispatch it (ADR-003 §5.10). A malformed action is a `TypeError`. */
  act(operator: Principal, holdId: string, action: DeadLetterAction): Promise<DeadLetterActionResponse>;
}

/**
 * What the queue is built from, once per gate.
 *
 * @since v2.0 (Phase 18)
 */
export interface ApprovalQueueOptions {
  readonly holds: HoldStore;
  readonly runner: Runner;
  /** The approver's role: the deployment's role mapping; must not throw (the gate's fails closed). */
  roleOf(principal: Principal): string | undefined;
  /** The approver API's resource identifier, which statements and signed actions name. */
  readonly resource: string;
  /** Accept a static approver principal (the developer approver, ADR-004 decision 10). Default false. */
  readonly developerApprover?: boolean | undefined;
  /** Roles allowed to approve their own calls (ADR-003 §5.2 rule 4's exception). Default none. */
  readonly selfApprovalRoles?: ReadonlySet<string> | undefined;
  /** The caller-status hook (ADR-004 decision 1), if the deployment configures one. */
  readonly callerStatus?: CallerStatusCheck | undefined;
  /** The hook's timeout (default 5 s). */
  readonly callerStatusTimeoutMs?: number | undefined;
  /** The quotas a dead-letter settlement releases or commits (18-12). */
  readonly quotas: Quotas;
  /** The rulebook: each tool's dead-letter and override roles (18-12). */
  readonly rulebook: NormalisedRulebook | undefined;
  /** This copy's tool servers: a proof verifier is asked only about a dead letter made for them (21D). */
  binding(): UpstreamBinding;
  /** A `ProofVerifier` per tool name (ADR-004; 18-12). */
  readonly proofVerifiers?: Readonly<Record<string, ProofVerifier>> | undefined;
  /** A proof verifier's timeout (default 5 s). */
  readonly proofVerifierTimeoutMs?: number | undefined;
  /**
   * The gate clock's alarm (D-18-51): true while the system clock is more
   * than 5 s behind the gate's time, as of the last `holds.now()`; the gate
   * counts each true answer as a refusal. Decisions and dead-letter actions
   * are then refused with `clock_unavailable`. Default: never.
   */
  clockRefuses?(): boolean;
}

/** Compare-and-set passes of one decision before it gives up: room for H-10's 100 forced conflicts. */
export const DECIDE_ATTEMPTS = 128;

/** The answer when the journal can't take a decision (D9, a newer generation, an unresolved commit): the hold is unchanged. */
const JOURNAL_UNAVAILABLE: ApprovalDecisionResponse = Object.freeze({ ok: false as const, reason: 'journal_unavailable' as const });

/** Holds per page of `list` by default, and at most. */
export const HOLD_PAGE = 50;
export const HOLD_PAGE_MAX = 100;

/** Every `HoldStatus`, for `list`'s filter. */
export const HOLD_STATUSES: ReadonlySet<string> = new Set<HoldStatus>([
  'pending',
  'approved',
  'executing',
  'completed',
  'failed',
  'uncertain',
  'not_done',
  'refused',
  'denied',
  'expired',
  'closed',
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A stored hold of either kind, as read (the view reads the same shape). */
type AnyHold = ViewedHold;

/**
 * Build the approval queue.
 *
 * @since v2.0 (Phase 18)
 */
export function createApprovalQueue(opts: ApprovalQueueOptions): ApprovalQueue {
  const { holds, runner, resource } = opts;
  const { store } = holds;
  // A role-only deployment's store takes no evidence (D-19-04): no refusal record is built. Holds need a rulebook or a
  // risk engine, so such a deployment only ever refuses here.
  const recording = takesEvidence(store);
  const selfApprovalRoles = opts.selfApprovalRoles ?? new Set<string>();

  const roleFor = (principal: Principal): string | undefined => opts.roleOf(principal);
  const ruleOf = (tool: string) => (opts.rulebook !== undefined && Object.hasOwn(opts.rulebook.tools, tool) ? opts.rulebook.tools[tool] : undefined);

  /** The hold, call or plan, unless unknown or past its tombstone. `onDisk`: for a view, not for a decision. */
  const readHold = async (key: string, now: number, how: Pick<ReadOptions, 'onDisk'> = {}): Promise<AnyHold | undefined> => {
    const found = await store.get<CallHoldRecord | PlanHoldRecord>(key, { ...how, fresh: true });
    if (found === undefined) return undefined;
    const record = found.value;
    if (record.tombstoneUntil !== undefined && now >= record.tombstoneUntil) return undefined;
    if (record.kind === 'plan') return { kind: 'plan', key, version: found.version, record };
    return { kind: 'call', read: { key, version: found.version, record } };
  };

  /** The hold's key and version as read, for a batch's `expect`. */
  const readAt = (hold: AnyHold): Record<string, number> => {
    const { key, version } = hold.kind === 'plan' ? hold : hold.read;
    return { [key]: version };
  };

  const decidable = (hold: AnyHold): DecidableHold => {
    if (hold.kind === 'plan') {
      const r = hold.record;
      return {
        status: r.status,
        ...(r.tenant === undefined ? {} : { tenant: r.tenant }),
        roles: r.approverRoles,
        callerKeys: r.callerKeys,
        statementDigest: r.statementDigest,
        expiresAt: r.expiresAt,
        decisions: r.decisions,
      };
    }
    const r = hold.read.record;
    return {
      status: r.status,
      ...(r.tenant === undefined ? {} : { tenant: r.tenant }),
      roles: [r.approverRole, ...alternatesOf(r, ruleOf(r.tool))],
      callerKeys: r.callerKeys,
      statementDigest: r.statementDigest,
      expiresAt: r.expiresAt,
      decisions: r.decided === undefined ? [] : [r.decided],
    };
  };

  /** What every evidence record and grant of a hold names: its caller's pseudonym and role as stored with it (board Q6a), and a call hold's facts. */
  const subjectOf = (hold: AnyHold) => {
    const r = hold.kind === 'plan' ? hold.record : hold.read.record;
    return {
      principalKey: r.principalKey,
      role: r.callerRole ?? null,
      tool: r.tool,
      contentHash: r.contentHash,
      planId: r.planId,
      policyHash: r.policyHash,
      facts: hold.kind === 'plan' ? null : hold.read.record.facts,
    };
  };

  const approvalRecord = (
    holdId: string | null,
    hold: AnyHold | undefined,
    ring: LoadedKeyRing,
    approver: Principal,
    decisionId: string,
    now: number,
    outcome: 'allow' | 'deny',
    rules: readonly string[],
    approval: ApprovalEvidence,
  ): EvidenceRecord => {
    const subject = hold === undefined ? undefined : subjectOf(hold);
    return buildCallerEvidence({
      ts: now,
      phase: 'approval',
      decisionId,
      // The hold's caller and role; for an attempt on no known hold, the approver's own pseudonym and no role.
      ...(subject === undefined ? { principalKey: principalDigest(holds.principalKey(), approver), rulesFired: rules } : recordedCaller(holds.principalKey(), subject.principalKey, rules)),
      role: subject?.role ?? null,
      ...(subject === undefined ? { tool: '' } : toolRefOf(ring, subject.tool)),
      argHash: subject?.contentHash ?? null,
      outcome,
      planId: subject?.planId ?? null,
      holdId: hold === undefined ? null : holdId,
      policyHash: subject?.policyHash ?? UNCHAINED,
      facts: subject?.facts ?? null,
      approval,
    });
  };

  type AttemptContext = {
    holdId: string; hold: AnyHold | undefined; ring: LoadedKeyRing; approver: Principal; role: string | undefined;
    decisionId: string; now: number; decision: 'approve' | 'deny';
  };

  /** The `approval` record of a refused attempt: the approver's keyed digest, role and kind, and the rule. */
  const refusedRecord = (rule: string, ctx: AttemptContext): EvidenceRecord => {
    const approval: ApprovalEvidence = {
      decision: ctx.decision,
      approverKey: approverKeyOf(holds.principalKey(), ctx.approver),
      approverRole: ctx.role ?? '',
      approverKind: ctx.approver.kind,
      selfApproval: false,
      statementDigest: ctx.hold === undefined ? UNCHAINED : decidable(ctx.hold).statementDigest,
      actionDigest: UNCHAINED,
    };
    return approvalRecord(ctx.holdId, ctx.hold, ctx.ring, ctx.approver, ctx.decisionId, ctx.now, 'deny', [rule], approval);
  };

  /**
   * A refused attempt: one `approval` record naming the approver and the
   * rule; the hold is unchanged. Best effort: the answer is the same either
   * way. An approver that is no usable principal, or a deployment without
   * evidence (D-19-04), has nothing to record.
   */
  const refused = async (reason: KnownApprovalRefusal, rule: string, ctx: AttemptContext): Promise<ApprovalDecisionResponse> => {
    if (recording && isUsablePrincipal(ctx.approver)) {
      await store.commit(withRecords({ put: {} }, { evidence: [refusedRecord(rule, ctx)] })).catch(() => undefined);
    }
    return { ok: false, reason };
  };

  /**
   * Commit a decision's batch: the answer once it is durable; undefined to
   * decide again from a fresh read (a version conflict, or an expiry at the
   * lock); `journal_unavailable` when the journal can't take the decision (a D9
   * cause, a newer generation, a durable wait that timed out, a failed journal;
   * draft 2.7, 1.7 part 3), the hold unchanged; an error when the store refuses
   * it otherwise. A batch whose durable wait timed out may still land. It needs
   * nothing then: none of these starts a run or charges usage, and the hold is
   * as the approver decided.
   */
  const commitDecision = async (
    batch: CommitBatch,
    records: { readonly evidence: readonly EvidenceRecord[]; readonly events: readonly HoldEvent[] },
    answer: ApprovalDecisionResponse,
  ): Promise<ApprovalDecisionResponse | undefined> => {
    const committed = await store.commit(withRecords(batch, records)).catch((error: unknown) => {
      if (rejectionConflict(error) === 'journal_failed') return { ok: false as const, conflict: 'journal_failed' };
      throw error;
    });
    if (committed.ok) return answer;
    if (committed.conflict.startsWith('version:') || committed.conflict === 'notAfter') return undefined;
    if (decisionUnavailable(committed.conflict)) return JOURNAL_UNAVAILABLE;
    throw new Error('MCPack: the decision could not be recorded: the state store refused it.');
  };

  /** The current status of a hold, for a repeated decision. */
  const statusOf = (hold: AnyHold): ApprovalDecisionResponse => {
    if (hold.kind === 'plan') return { ok: true, status: hold.record.status };
    const r = hold.read.record;
    return { ok: true, status: r.status, ...(r.refusal === undefined ? {} : { refusal: r.refusal }) };
  };

  /** The dedupe entry's deletion, while it still points at this hold. */
  const dedupeParts = async (read: ReadHold): Promise<{ expect: Record<string, number>; put: Record<string, unknown> }> => {
    const entry = await store.get<DedupeEntry>(read.record.dedupeKey, { fresh: true });
    if (entry?.value.holdKey !== read.key) return { expect: {}, put: {} };
    return { expect: { [read.record.dedupeKey]: entry.version }, put: { [read.record.dedupeKey]: null } };
  };

  /** D-18-49: the hold stops counting toward the person's pending holds. */
  const releaseParts = async (
    personKey: KeyedDigest,
    until: number,
  ): Promise<{ expect: Record<string, number>; put: Record<string, unknown> }> => {
    const key = admissionKeyOfPerson(personKey);
    const found = await store.get<UserAdmission>(key, { fresh: true });
    if (found === undefined) return { expect: {}, put: {} };
    const next = releaseHold(found.value, until);
    if (next === found.value) return { expect: {}, put: {} };
    return { expect: { [key]: found.version }, put: { [key]: next } };
  };

  // ─── Call holds ──────────────────────────────────────────────────────────────

  const decideCall = async (
    ctx: {
      holdId: string; ring: LoadedKeyRing; approver: Principal; role: string; decisionId: string; now: number;
      request: ApprovalDecisionRequest; selfApproval: boolean; status: CallerStatusAsk; lost: number;
    },
    hold: Extract<AnyHold, { kind: 'call' }>,
  ): Promise<ApprovalDecisionResponse | undefined> => {
    const { read } = hold;
    const { record } = read;
    const { holdId, ring, approver, role, decisionId, now, request } = ctx;
    const decided: RecordedDecision = { decision: request.decision, approverKey: approverKeyOf(holds.principalKey(), approver), approverRole: role, at: now };
    const action = signedAction({ resource, holdId, statementDigest: record.statementDigest, action: request.decision, notAfter: record.expiresAt });
    const approval: ApprovalEvidence = {
      decision: request.decision,
      approverKey: decided.approverKey,
      approverRole: role,
      approverKind: approver.kind,
      selfApproval: ctx.selfApproval,
      statementDigest: record.statementDigest,
      actionDigest: actionDigestOf(action),
      ...(request.attestation === undefined ? {} : { attestation: request.attestation }),
    };
    const dedupe = await dedupeParts(read);

    if (request.decision === 'deny') {
      const next: CallHoldRecord = { ...record, status: 'denied', decided, ...finalTimes(record, now, holds.resultRetentionMs, holds.tombstoneMarginMs) };
      return commitDecision(
        {
          expect: { ...dedupe.expect, [read.key]: read.version },
          put: { ...dedupe.put, [read.key]: next, [requestKeyOf(read.key)]: null },
        },
        {
          evidence: [approvalRecord(holdId, hold, ring, approver, decisionId, now, 'deny', ['approval.denied'], approval)],
          events: [buildHoldEvent({ eventId: eventId(), type: 'hold.decided', holdId, kind: 'call', status: 'denied', approverRole: record.approverRole, at: now })],
        },
        { ok: true, status: 'denied' },
      );
    }

    // An approval: the run on approval, with the decision's own parts in its batch.
    const release = await releaseParts(record.userKey, record.expiresAt);
    const grantKey = grantKeyOf(read.key, 0);
    const grant: ApprovalGrant = {
      ...approval,
      holdId,
      principalKey: record.principalKey,
      contentHash: record.contentHash,
      planId: record.planId,
      policyHash: record.policyHash,
      grantedAt: now,
    };
    const parts: BatchParts = {
      expect: { ...dedupe.expect, ...release.expect, [grantKey]: 0 },
      put: { ...dedupe.put, ...release.put, [grantKey]: grant },
      evidence: [approvalRecord(holdId, hold, ring, approver, decisionId, now, 'allow', ['approval.approved'], approval)],
      events: [],
    };
    const verdict = await runner.attempt({ holdId, hold: read, decisionId, approval, decided, parts, status: ctx.status, lost: ctx.lost });
    switch (verdict.kind) {
      case 'retry':
        return undefined;
      case 'refuse':
        // The journal couldn't take the run's reservation: the hold stays pending (draft 2.7), or, if the batch lands
        // late, ends as never sent (`src/approvals/run.ts`).
        if (verdict.reason === 'journal_unavailable') return JOURNAL_UNAVAILABLE;
        return refused(verdict.reason, verdict.rule, { ...ctx, hold, decision: 'approve' });
      case 'started':
        return { ok: true, status: 'executing' };
      default: {
        // A check at run time failed: the approval is recorded and used up; nothing runs.
        const next: CallHoldRecord = {
          ...record,
          status: 'refused',
          refusal: verdict.refusal,
          ...(verdict.generic === true ? { genericAnswer: true as const } : {}),
          decided,
          ...finalTimes(record, now, holds.resultRetentionMs, holds.tombstoneMarginMs),
        };
        const why = buildCallerEvidence({
          ts: now,
          phase: 'completed',
          decisionId,
          ...recordedCaller(holds.principalKey(), record.principalKey, finalRules(verdict)),
          role: record.callerRole ?? null,
          ...toolRefOf(ring, record.tool),
          argHash: record.contentHash,
          outcome: 'deny',
          planId: record.planId,
          holdId,
          policyHash: record.policyHash,
          facts: record.facts,
        });
        return commitDecision(
          {
            expect: { ...parts.expect, [read.key]: read.version },
            put: { ...parts.put, [read.key]: next, [requestKeyOf(read.key)]: null },
          },
          {
            evidence: [...parts.evidence, why],
            events: [buildHoldEvent({ eventId: eventId(), type: 'hold.completed', holdId, kind: 'call', status: 'refused', approverRole: record.approverRole, at: now })],
          },
          { ok: true, status: 'refused', refusal: verdict.refusal },
        );
      }
    }
  };

  // ─── Plan holds (D-18-42) ─────────────────────────────────────────────────────

  const decidePlan = async (
    ctx: { holdId: string; ring: LoadedKeyRing; approver: Principal; role: string; decisionId: string; now: number; request: ApprovalDecisionRequest; selfApproval: boolean },
    hold: Extract<AnyHold, { kind: 'plan' }>,
  ): Promise<ApprovalDecisionResponse | undefined> => {
    const { record } = hold;
    const { holdId, ring, approver, role, decisionId, now, request } = ctx;
    const decided: RecordedDecision = { decision: request.decision, approverKey: approverKeyOf(holds.principalKey(), approver), approverRole: role, at: now };
    const decisions = [...record.decisions, decided];
    const action = signedAction({ resource, holdId, statementDigest: record.statementDigest, action: request.decision, notAfter: record.expiresAt });
    const approval: ApprovalEvidence = {
      decision: request.decision,
      approverKey: decided.approverKey,
      approverRole: role,
      approverKind: approver.kind,
      selfApproval: ctx.selfApproval,
      statementDigest: record.statementDigest,
      actionDigest: actionDigestOf(action),
      ...(request.attestation === undefined ? {} : { attestation: request.attestation }),
    };
    const plan = await store.get<PlanRecord>(record.planKey, { fresh: true });
    const event = (status: HoldStatus): HoldEvent =>
      planHoldEvent({ eventId: eventId(), type: 'hold.decided', holdId, status, approverRole: record.approverRole, at: now }, record.approverRoles);
    const expect: Record<string, number> = { [hold.key]: hold.version };
    const put: Record<string, unknown> = {};
    const events: HoldEvent[] = [];
    let status: PlanHoldRecord['status'] = 'pending';
    let notAfter: number | undefined;

    if (request.decision === 'deny') {
      // A denial by any required role denies the plan (D-18-42); the hold keeps counting (D-18-49).
      status = 'denied';
      if (plan !== undefined && plan.value.status === 'pending') {
        expect[record.planKey] = plan.version;
        put[record.planKey] = { ...plan.value, status: 'closed' };
      }
      events.push(event('denied'));
    } else {
      const index = record.approverRoles.indexOf(role);
      const grantKey = grantKeyOf(hold.key, index);
      const grant: ApprovalGrant = {
        ...approval,
        holdId,
        principalKey: record.principalKey,
        contentHash: record.contentHash,
        planId: record.planId,
        policyHash: record.policyHash,
        grantedAt: now,
      };
      expect[grantKey] = 0;
      put[grantKey] = grant;
      const approvedBy = new Set(decisions.filter((d) => d.decision === 'approve').map((d) => d.approverRole));
      if (record.approverRoles.every((r) => approvedBy.has(r))) {
        // The last required role: the plan is approved (L-13: not after its own expiry). A plan that
        // is gone or no longer pending can't be: the hold expires in the batch that records this.
        if (plan === undefined || plan.value.status !== 'pending') {
          return expire(hold, { holdId, hold, ring, approver, role, decisionId, now, decision: 'approve' }, 'approval.plan_gone');
        }
        status = 'approved';
        expect[record.planKey] = plan.version;
        put[record.planKey] = { ...plan.value, status: 'approved' };
        notAfter = plan.value.expiresAt;
        const release = await releaseParts(record.userKey, record.countsUntil);
        Object.assign(expect, release.expect);
        Object.assign(put, release.put);
        events.push(event('approved'));
      }
    }
    const next: PlanHoldRecord = { ...record, status, decisions, ...(status === 'pending' ? {} : holds.planFinalTimes(record, now)) };
    put[hold.key] = next;
    // A final plan hold no longer needs its sealed request (the caller's principal and the requester salt).
    if (status !== 'pending') put[requestKeyOf(hold.key)] = null;
    const rule = request.decision === 'deny' ? 'approval.denied' : status === 'approved' ? 'approval.approved' : 'approval.approved_partly';
    return commitDecision(
      notAfter === undefined ? { expect, put } : { expect, put, notAfter },
      {
        evidence: [approvalRecord(holdId, hold, ring, approver, decisionId, now, request.decision === 'deny' ? 'deny' : 'allow', [rule], approval)],
        events,
      },
      { ok: true, status },
    );
  };

  // ─── decide ──────────────────────────────────────────────────────────────────

  const decide: ApprovalQueue['decide'] = async (given, holdId, request) => {
    // Draft §7: only the checked copy from here on; one that fails is answered as an unusable approver.
    const approver = principalAtEntry(given, 'a caller of handle.approvals');
    if (!isRecord(request) || (request.decision !== 'approve' && request.decision !== 'deny')) {
      throw new TypeError('MCPack: a decision must be { decision: "approve" | "deny", statementDigest, attestation? }.');
    }
    const decisionId = newDecisionId();
    // One caller-status answer per decision, reused across its retries for 30 s (ADR-003 §5.4).
    const status = callerStatusFor(opts.callerStatus, () => holds.now(), { timeoutMs: opts.callerStatusTimeoutMs });
    for (let attempt = 0; attempt < DECIDE_ATTEMPTS; attempt += 1) {
      const now = holds.now();
      const ring = holds.contentKey();
      const usable = isUsablePrincipal(approver);
      const role = usable ? roleFor(approver) : undefined;
      // D-18-51: while the clock alarm is active nothing is decided and the hold stays pending. Before
      // the hold is read, so the answer is the same for every hold ID.
      if (opts.clockRefuses?.() === true) {
        const unread = { holdId: String(holdId), hold: undefined, ring, approver, role, decisionId, now, decision: request.decision };
        return refused('clock_unavailable', 'approval.clock_unavailable', unread);
      }
      const hold = typeof holdId === 'string' ? await readHold(holdKeyOf(ring, holdId), now) : undefined;
      const base = { holdId: String(holdId), hold, ring, approver, role, decisionId, now, decision: request.decision };
      if (hold === undefined) return refused('not_found', 'approval.unknown_hold', base);
      const verdict = ruleAR({
        ring,
        principalRing: holds.principalKey(),
        approver,
        approverRole: role,
        decision: request.decision,
        statementDigest: request.statementDigest,
        hold: decidable(hold),
        now,
        developerApprover: opts.developerApprover === true,
        selfApprovalRoles,
      });
      if (verdict.ok === false && verdict.reason === 'not_found') return refused('not_found', verdict.rule, base);
      // The attestation is a request field: refused before the rest, never cut (ADR-004 decision 12).
      const badAttestation = attestationRefusal(request.attestation);
      if (badAttestation !== undefined) return refused(badAttestation, `approval.${badAttestation}`, base);
      // Both say that the hold was decided, so the batch it was read from must be on disk.
      if (verdict.ok === 'repeat' || (verdict.ok === false && verdict.reason === 'already_decided')) {
        const said = await whetherOnDisk(store, readAt(hold));
        if (said === 'unavailable') return JOURNAL_UNAVAILABLE;
        if (said === 'read_again') continue;
      }
      if (verdict.ok === 'repeat') return statusOf(hold);
      if (verdict.ok === false) {
        if (verdict.reason !== 'expired') return refused(verdict.reason, verdict.rule, base);
        const answer = await expire(hold, base, verdict.rule);
        if (answer === undefined) continue;
        return answer;
      }
      const ctx = { holdId, ring, approver, role: role!, decisionId, now, request, selfApproval: verdict.selfApproval, status, lost: attempt };
      const answer = hold.kind === 'plan' ? await decidePlan(ctx, hold) : await decideCall(ctx, hold);
      if (answer !== undefined) return answer;
    }
    throw new Error('MCPack: the decision could not be recorded: the hold kept changing; try again.');
  };

  /**
   * A decision after the hold's expiry, or the last approval of a plan hold
   * whose plan is gone: `expired`, and the hold moves to `expired` in the
   * batch that records the attempt, its sealed request deleted. Undefined when
   * that batch conflicted: decide again. Until that batch is on disk the answer
   * is `journal_unavailable`, past the hold's time too: another copy's decision,
   * made in time, can still land first, and an approved call then runs.
   */
  const expire = async (hold: AnyHold, ctx: AttemptContext, rule: string): Promise<ApprovalDecisionResponse | undefined> => {
    let batch: CommitBatch;
    const evidence: EvidenceRecord[] = [refusedRecord(rule, ctx)];
    const events: HoldEvent[] = [];
    if (hold.kind === 'plan') {
      const parts = holds.planExpireParts(ctx.holdId, hold, ctx.now, ctx.decisionId);
      batch = { expect: parts.expect, put: parts.put };
      evidence.push(...parts.evidence);
      events.push(...parts.events);
    } else {
      const parts = holds.expireParts(ctx.holdId, hold.read, ctx.now, ctx.decisionId);
      const dedupe = await dedupeParts(hold.read);
      batch = { expect: { ...parts.expect, ...dedupe.expect }, put: { ...parts.put, ...dedupe.put } };
      evidence.push(parts.evidence);
      events.push(parts.event);
    }
    return commitDecision(batch, { evidence, events }, { ok: false, reason: 'expired' });
  };

  // Dead letters (18-12): the same rule AR, with each tool's dead-letter roles.
  const dead = createDeadLetters({
    holds,
    runner,
    quotas: opts.quotas,
    rulebook: opts.rulebook,
    roleOf: roleFor,
    resource,
    developerApprover: opts.developerApprover,
    selfApprovalRoles,
    callerStatus: opts.callerStatus,
    callerStatusTimeoutMs: opts.callerStatusTimeoutMs,
    binding: () => opts.binding(),
    proofVerifiers: opts.proofVerifiers,
    proofVerifierTimeoutMs: opts.proofVerifierTimeoutMs,
    clockRefuses: opts.clockRefuses,
  });

  // ─── Views (18-13) ───────────────────────────────────────────────────────────

  /**
   * Whether the approver may see the hold (rule AR rules 1 to 3: verified, the
   * caller's tenant, one of the hold's roles), and if so whether an approval
   * by them would be refused as a self-approval (rule 4).
   */
  const visibility = (
    ring: LoadedKeyRing,
    approver: Principal,
    role: string | undefined,
    hold: AnyHold,
  ): { readonly selfApproval: boolean } | undefined => {
    const d = decidable(hold);
    const rules = (self: boolean) =>
      actorRules({
        ring,
        actor: approver,
        role,
        roles: d.roles,
        tenant: d.tenant,
        callerKeys: d.callerKeys,
        self,
        developerApprover: opts.developerApprover === true,
        selfApprovalRoles,
        prefix: 'approval',
      });
    if (!rules(false).ok) return undefined;
    const asApproval = rules(true);
    return { selfApproval: !asApproval.ok && asApproval.reason === 'self_approval' };
  };

  /**
   * The hold's view, if the approver may see it. A hold and its request are two reads: one that is pending without its
   * statement was decided between them, so it is read again ({@link VIEW_READS_AGAIN}).
   */
  const viewFor = async (ring: LoadedKeyRing, approver: Principal, role: string | undefined, holdId: string, read: AnyHold | undefined, now: number): Promise<HoldView | undefined> => {
    let hold = read;
    for (let again = 0; ; again += 1) {
      const seen = hold === undefined ? undefined : visibility(ring, approver, role, hold);
      if (hold === undefined || seen === undefined) return undefined;
      const view = await readHoldView({ holds, resource }, holdId, hold, seen.selfApproval);
      if (view.status !== 'pending' || view.statement !== undefined || again === VIEW_READS_AGAIN) return view;
      hold = await readHold(hold.kind === 'plan' ? hold.key : hold.read.key, now, { onDisk: true });
    }
  };

  const get: ApprovalQueue['get'] = async (given, holdId) => {
    const approver = principalAtEntry(given, 'a caller of handle.approvals');
    if (typeof holdId !== 'string' || !isUsablePrincipal(approver)) return undefined;
    const ring = holds.contentKey();
    const now = holds.now();
    return viewFor(ring, approver, roleFor(approver), holdId, await readHold(holdKeyOf(ring, holdId), now, { onDisk: true }), now);
  };

  const list: ApprovalQueue['list'] = async (given, filter) => {
    const approver = principalAtEntry(given, 'a caller of handle.approvals');
    const status: unknown = isRecord(filter) ? filter.status : undefined;
    if (status !== undefined && (typeof status !== 'string' || !HOLD_STATUSES.has(status))) {
      throw new TypeError('MCPack: a hold list filter\'s status must be a hold status, such as "pending".');
    }
    if (!isUsablePrincipal(approver)) return { holds: [] };
    const now = holds.now();
    const ring = holds.contentKey();
    const role = roleFor(approver);
    const wanted = isRecord(filter) ? filter.limit : undefined;
    const limit = typeof wanted === 'number' && Number.isInteger(wanted) && wanted > 0 ? Math.min(wanted, HOLD_PAGE_MAX) : HOLD_PAGE;
    const cursor = isRecord(filter) && typeof filter.cursor === 'string' ? filter.cursor : undefined;
    const views: HoldView[] = [];
    let last: string | undefined;
    for await (const [key, entry] of store.scan('hold/', { fresh: true, onDisk: true })) {
      const position = key.slice('hold/'.length);
      if (cursor !== undefined && position <= cursor) continue;
      const record = entry.value as CallHoldRecord | PlanHoldRecord;
      if (record.tombstoneUntil !== undefined && now >= record.tombstoneUntil) continue;
      if (status !== undefined && record.status !== status) continue;
      const hold: AnyHold =
        record.kind === 'plan'
          ? { kind: 'plan', key, version: entry.version, record }
          : { kind: 'call', read: { key, version: entry.version, record } };
      if (visibility(ring, approver, role, hold) === undefined) continue;
      if (views.length === limit) return { holds: views, next: last! };
      let holdId: string;
      try {
        holdId = holds.holdIdOf(key, record);
      } catch {
        // Its ID is sealed under a request key this copy lacks: it can't be named here.
        continue;
      }
      const view = await viewFor(ring, approver, role, holdId, hold, now);
      // Read again, it may no longer be one the filter asks for.
      if (view === undefined || (status !== undefined && view.status !== status)) continue;
      views.push(view);
      last = position;
    }
    return { holds: views };
  };

  return Object.freeze({ list, get, decide, deadLetters: dead.deadLetters, deadLetter: dead.deadLetter, act: dead.act });
}

const eventId = (): string => `evt_${randomBytes(16).toString('base64url')}`;
