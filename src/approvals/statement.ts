/**
 * The hold statement and the signed action (ADR-004 `HoldStatement`,
 * `SignedAction`, decisions 10 and 12; ADR-003 §5.2 rule 5; red team RT-09).
 *
 * **The single source.** A hold's statement is built here and only here, by
 * {@link holdStatement}: a pure function of the hold record and what the
 * approver is shown of the request (its salted `requestDigest`, the salted
 * `requesterDigest`, and the plan's scope). Hold admission (18-10, call holds)
 * and `declare_intent` (plan holds) compute {@link statementDigestOf} once,
 * when the hold is created, and persist it on the hold
 * (`Hold.statementDigest`, QA LOW-7), so a hold can be decided or settled
 * after its sealed request is deleted. Rule AR checks a decision's
 * `statementDigest` against that persisted digest. The approver view (18-13)
 * rebuilds the statement with the same function, from the hold record, the
 * sealed request and the plan record, and gets the same digest: everything the
 * statement covers can't change while the hold is pending.
 *
 * **Digests.** `statementDigest` and `actionDigest` are `sha384:` digests (the
 * active method, ADR-004 decision 9) of the object's canonical JSON: keys
 * sorted by UTF-16 code unit, no whitespace (RFC 8785 for these values, which
 * hold only strings, safe integers, booleans, arrays and objects). An approval
 * service that wants proof of the decision itself has its approver sign the
 * {@link SignedAction}; MCPack records its digest next to the opaque
 * attestation and never verifies the signature (decision 12).
 *
 * @since v2.0 (Phase 18)
 */
import { createHash } from 'node:crypto';
import { canonicalise } from '../canonical.js';
import type { DelegationHop } from '../contracts.js';
import type { Digest, KeyedDigest } from '../crypto/digest.js';
import type { Limits } from '../engine/risk-engine.js';
import type { Facts } from '../state/store.js';

/**
 * Who asked, as verified when the hold was created (ADR-004 `Requester`):
 * the identity fields of the caller's principal, never the whole principal
 * or a token. Raw identity; the raw-data retention setting applies. Its
 * salted digest is the statement's `requesterDigest`.
 *
 * @since v2.0 (Phase 18)
 */
export interface Requester {
  readonly kind: 'verified' | 'static';
  readonly issuer: string;
  readonly subject: string;
  readonly clientId?: string;
  readonly delegation: readonly DelegationHop[];
}

/**
 * The approver API's resource identifier when the deployment configures none
 * (`identity.resources.approver`): statements still name a deployment.
 *
 * @since v2.0 (Phase 18)
 */
export const DEFAULT_APPROVER_RESOURCE = 'urn:mcpack:approver';

/**
 * The scope of the hold's plan, which can't change while the hold is pending
 * (red team RT-09); for a plan hold, what approving grants. Limits are per
 * tool (G1).
 *
 * @since v2.0 (Phase 18)
 */
export interface PlanScope {
  readonly tools: readonly string[];
  readonly limits: Readonly<Record<string, Required<Limits>>>;
  readonly targets: Readonly<Record<string, readonly string[]>>;
  readonly expiresAt: number;
}

/**
 * What an approver reviews and may sign (ADR-004 `HoldStatement`).
 * `statementDigest` is {@link statementDigestOf} of it. It covers everything
 * shown that can't change while the hold is pending, including who asked and
 * the plan's scope; the agent's own words and the plan's usage are shown but
 * not covered.
 *
 * Differences from ADR-004 v0 (change log, D-18-14): `planId` and `planScope`
 * are null for a hold on a tool that needs no plan; `planScope.limits` is per
 * tool (G1); a plan hold lists every role that must approve in
 * `approverRoles` (D-18-42).
 *
 * @since v2.0 (Phase 18)
 */
export interface HoldStatement {
  readonly v: 0;
  /** The approver API's resource identifier (its token audience), which names the deployment. */
  readonly resource: string;
  readonly holdId: string;
  readonly kind: 'call' | 'plan';
  /** The held tool; `declare_intent` for a plan hold. */
  readonly tool: string;
  /** A call hold's keyed content hash; a plan hold's keyed hash of its canonical plan request. */
  readonly contentHash: KeyedDigest;
  readonly planId: string | null;
  readonly policyHash: Digest;
  readonly approverRole: string;
  /** A plan hold: every distinct role that must approve, in request order (D-18-42). */
  readonly approverRoles?: readonly string[];
  /** The caller's canonical tenant; null when the caller has none, and then no approver matches the hold. */
  readonly tenant: string | null;
  /** Computed by the gate. Never the agent's description. */
  readonly facts: Facts;
  /** Present exactly when the request is shown: the digest of `{ salt: requestSalt, request }`. */
  readonly requestDigest?: Digest;
  /** The digest of `{ salt: requesterSalt, requester }`: who asked, salted. */
  readonly requesterDigest: Digest;
  readonly planScope: PlanScope | null;
  readonly createdAt: number;
  readonly expiresAt: number;
}

/**
 * What {@link holdStatement} reads: the hold record's fields, the request as
 * displayed (its salted digests) and the plan's scope.
 *
 * @since v2.0 (Phase 18)
 */
export interface HoldStatementInput {
  readonly resource: string;
  readonly holdId: string;
  readonly hold: {
    readonly kind: 'call' | 'plan';
    readonly tool: string;
    readonly contentHash: KeyedDigest;
    readonly planId: string | null;
    readonly policyHash: Digest;
    readonly approverRole: string;
    readonly approverRoles?: readonly string[];
    readonly tenant?: string;
    readonly facts: Facts;
    readonly createdAt: number;
    readonly expiresAt: number;
  };
  readonly requestDigest?: Digest;
  readonly requesterDigest: Digest;
  readonly planScope: PlanScope | null;
}

/** The `sha384:` digest of a value's canonical JSON. */
export function jsonDigest(value: unknown): Digest {
  return `sha384:${createHash('sha384').update(canonicalise(value), 'utf8').digest('hex')}`;
}

/**
 * Build a hold's statement. Pure and frozen; the one definition (see the
 * module comment).
 *
 * @since v2.0 (Phase 18)
 */
export function holdStatement(input: HoldStatementInput): HoldStatement {
  const { hold } = input;
  const scope = input.planScope;
  return Object.freeze({
    v: 0 as const,
    resource: input.resource,
    holdId: input.holdId,
    kind: hold.kind,
    tool: hold.tool,
    contentHash: hold.contentHash,
    planId: hold.planId,
    policyHash: hold.policyHash,
    approverRole: hold.approverRole,
    ...(hold.approverRoles === undefined ? {} : { approverRoles: Object.freeze([...hold.approverRoles]) }),
    tenant: hold.tenant ?? null,
    facts: hold.facts,
    ...(input.requestDigest === undefined ? {} : { requestDigest: input.requestDigest }),
    requesterDigest: input.requesterDigest,
    planScope:
      scope === null
        ? null
        : Object.freeze({ tools: scope.tools, limits: scope.limits, targets: scope.targets, expiresAt: scope.expiresAt }),
    createdAt: hold.createdAt,
    expiresAt: hold.expiresAt,
  });
}

/**
 * The statement digest: `sha384` over the statement's canonical JSON.
 * Persisted on the hold at creation; safe to persist, because its only
 * argument-derived input is the salted `requestDigest` (QA F-13).
 *
 * @since v2.0 (Phase 18)
 */
export function statementDigestOf(statement: HoldStatement): Digest {
  return jsonDigest(statement);
}

/**
 * What an approval service signs for proof of the decision itself (ADR-004
 * `SignedAction`). The gate builds it from each decision and records its
 * digest as `ApprovalEvidence.actionDigest`, so a signature over it verifies
 * for exactly one decision: an approval and a denial of the same statement
 * differ, and so do two dead-letter actions naming different executions.
 *
 * @since v2.0 (Phase 18)
 */
export interface SignedAction {
  readonly v: 0;
  /** The statement's `resource`. */
  readonly resource: string;
  readonly holdId: string;
  readonly statementDigest: Digest;
  readonly action: 'approve' | 'deny' | 'settle_done' | 'settle_not_done' | 'redispatch';
  /** Dead-letter actions only: the execution acted on. */
  readonly executionId?: string;
  /** `settle_done` only. */
  readonly resultRef?: string;
  /** The hold's `expiresAt` for `approve` and `deny`; its `deadLetterUntil` for a dead-letter action. */
  readonly notAfter: number;
}

/**
 * Build a signed action, frozen, without absent optional fields.
 *
 * @since v2.0 (Phase 18)
 */
export function signedAction(input: Omit<SignedAction, 'v'>): SignedAction {
  return Object.freeze({
    v: 0 as const,
    resource: input.resource,
    holdId: input.holdId,
    statementDigest: input.statementDigest,
    action: input.action,
    ...(input.executionId === undefined ? {} : { executionId: input.executionId }),
    ...(input.resultRef === undefined ? {} : { resultRef: input.resultRef }),
    notAfter: input.notAfter,
  });
}

/**
 * The action digest: `sha384` over the signed action's canonical JSON.
 *
 * @since v2.0 (Phase 18)
 */
export function actionDigestOf(action: SignedAction): Digest {
  return jsonDigest(action);
}
