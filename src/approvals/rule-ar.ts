/**
 * Rule AR: who may decide a hold (ADR-003 §5.2; board decision 2026-12-05;
 * ADR-004 decisions 10 and 12).
 *
 * A decision counts only if all of these hold. They are checked in this
 * order, except that rule 6 comes before rule 5 (below); the first that fails
 * refuses it, the hold is unchanged, and the caller of {@link ruleAR} writes
 * an `approval` evidence record of the refused attempt (the approver's keyed
 * digest and the rule):
 *
 * 1. **A verified approver.** A usable principal of kind `verified`; a static
 *    one only where the deployment enables the developer approver (ADR-004
 *    decision 10). The audience check (a token for the approver API alone)
 *    happens where the token is verified, at the approver API (18-13).
 * 2. **The same tenant.** The approver's canonical tenant equals the caller's
 *    as recorded on the hold; a principal or hold without one matches
 *    nothing (red team RT-24).
 * 3. **The hold's approver role.** The approver's role (`RoleMapping`, no
 *    inheritance) is the hold's `approverRole` or one of its
 *    `alsoApprovedBy`, which a hold keeps only when its role is the rule's own
 *    (an engine-chosen role approves alone; a `v: 1` hold's alternates count
 *    only under the rule's own role: `alternatesOf`); for a plan hold, one of
 *    its required roles (D-18-42). Rule 4 below is untouched by a hold with
 *    two sources: they ask one role, so no second path to a self-approval.
 *    Rules 1 to 3 all read as `not_found`: to anyone who may not decide it,
 *    the hold doesn't exist.
 * 4. **No self-approval** (approvals only; a person may deny their own call).
 *    Each side's identifiers are compared as keyed digests under the content
 *    key, the same digests the hold stored for its caller (`callerKeysOf`):
 *    the person key, the own issuer and `sub` and every delegation hop as
 *    issuer and subject, and the OAuth client ID. Any common member is a
 *    self-approval. When the two tokens' issuers differ and an issuer-less
 *    hop on one side has the subject of a member on the other, the identity
 *    is ambiguous and refused alike (`approval.identity_ambiguous`).
 *    `selfApproval` is always `false` in 2.0. Self-approval is refused
 *    (ADR-003 §5.2); the field stays so a later release can record an
 *    allowed one.
 * 5. **Pending, unexpired, and what the approver saw.** `expired` once past
 *    the hold's expiry; `stale_statement` when the decision's
 *    `statementDigest` is not the hold's (`src/approvals/statement.ts`).
 * 6. **The first decision wins.** A hold that is no longer pending, or a plan
 *    hold whose approver's role has already decided, gets `already_decided`;
 *    the same decision repeated by the same approver gets the current status
 *    instead.
 *
 * **Rule 6 is checked before rule 5**, on purpose: a hold that was already
 * decided answers `already_decided` (or, to a repeat of the same decision,
 * its current status) even after its expiry, and whatever statement digest
 * the late decision carries. Only a hold still pending is judged expired or
 * stale.
 *
 * The attestation is checked as a request field first: base64url only and at
 * most 4 KiB, never cut (ADR-004 decision 12).
 *
 * Rules 1 to 4 are {@link actorRules}, which dead-letter actions use too
 * (ADR-003 §5.10, with the dead-letter roles; 18-12).
 *
 * @since v2.0 (Phase 18)
 */
import { PERSISTED_LIMITS } from '../contracts.js';
import type { Principal } from '../contracts.js';
import { keyedDigest } from '../crypto/digest.js';
import type { Digest, KeyedDigest } from '../crypto/digest.js';
import { callerKeysFor } from '../holds/hold-store.js';
import type { CallerKeys, RecordedDecision } from '../holds/hold-store.js';
import { isUsablePrincipal } from '../identity/resolver.js';
import type { LoadedKeyRing } from '../keys/provider.js';

/** The values of {@link ApprovalRefusal} this version answers: MCPack's own code uses this closed list. */
export type KnownApprovalRefusal =
  | 'not_found'
  | 'self_approval'
  | 'already_decided'
  | 'stale_statement'
  | 'expired'
  | 'attestation_invalid'
  | 'attestation_too_large'
  | 'record_too_large'
  | 'request_key_unavailable'
  | 'caller_check_unavailable'
  | 'engine_unavailable'
  /** D-18-51 (a Phase 18 addition, ADR-004 change log for Phase 20): the gate's clock alarm is active; retry later, the hold stays pending. */
  | 'clock_unavailable'
  /**
   * D9 (19-09; 19-FORMAT-DRAFT §10, §11.2): the journal can't take a decision now (the evidence buffer at its limit, its
   * disk nearly full, or the journal failed); nothing was read or written, the hold stays pending. Retry later. Also
   * the answer when the decision wasn't on disk within the durable wait: it may still be recorded, so look at the hold
   * before deciding again; an approval recorded that late never runs (`src/approvals/run.ts`). The
   * approver API answers HTTP 503 `{"error":"journal_unavailable"}`.
   */
  | 'journal_unavailable'
  /**
   * A watch copy approves nothing (21A-20; contracts draft 2.6, A-14): this deployment runs in watch mode, so
   * `decide` and `act` answer this before reading or writing. The approver API answers HTTP 409
   * `{"ok":false,"reason":"watch_mode"}`.
   */
  | 'watch_mode';

/**
 * Why a decision was not recorded (ADR-004 `ApprovalRefusal`). An open union: a later version may add a value.
 * A reader that meets one it doesn't know reads the hold again before deciding anything; an unknown value never means
 * that the call did not run (docs/contracts.md §6).
 *
 * @since v2.0 (Phase 18)
 */
export type ApprovalRefusal = KnownApprovalRefusal | (string & {});

/**
 * An approver's decision on a hold (ADR-004 `ApprovalDecisionRequest`).
 *
 * @since v2.0 (Phase 18)
 */
export interface ApprovalDecisionRequest {
  readonly decision: 'approve' | 'deny';
  /** Must equal the hold's statement digest: the approver decides on what they reviewed. */
  readonly statementDigest: Digest;
  /**
   * Opaque, for example the approver's own signature over the hold statement
   * or the signed action. Base64url only (`[A-Za-z0-9_-]`, no padding) and at
   * most 4 KiB; anything else is refused, never cut. Copied unchanged into
   * the grant and the evidence; never parsed or verified by MCPack.
   */
  readonly attestation?: string;
}

/** Characters an attestation may hold: base64url without padding. */
const BASE64URL = /^[A-Za-z0-9_-]*$/;

/**
 * The attestation's refusal, if any: `attestation_invalid` for anything but
 * a base64url string, `attestation_too_large` over 4 KiB (ADR-004 decision
 * 12). Absent is fine.
 *
 * @since v2.0 (Phase 18)
 */
export function attestationRefusal(attestation: unknown): 'attestation_invalid' | 'attestation_too_large' | undefined {
  if (attestation === undefined) return undefined;
  if (typeof attestation !== 'string' || !BASE64URL.test(attestation)) return 'attestation_invalid';
  return Buffer.byteLength(attestation, 'utf8') > PERSISTED_LIMITS.attestationBytes ? 'attestation_too_large' : undefined;
}

const APPROVER_LABEL = 'mcpack-approver-key-v1';

/**
 * The approver's pseudonymous key in evidence and on the hold: a keyed digest
 * of their person key (ADR-004 `ApprovalEvidence.approverKey`) under the
 * principal key, so pass the principal ring (board Q6b; 19-FORMAT-DRAFT §4).
 *
 * @since v2.0 (Phase 18)
 */
export function approverKeyOf(ring: LoadedKeyRing, approver: Principal): KeyedDigest {
  return keyedDigest(ring, APPROVER_LABEL, Buffer.from(approver.userKey, 'utf8'));
}

/**
 * Whether two sides' identifiers overlap (rule 4): `self` on a common member,
 * `ambiguous` when issuers differ and an issuer-less hop on one side has the
 * subject of a member on the other, else `none`.
 *
 * @since v2.0 (Phase 18)
 */
export function identityOverlap(approver: CallerKeys, caller: CallerKeys): 'none' | 'self' | 'ambiguous' {
  if (approver.person === caller.person) return 'self';
  const pairs = new Set<string>([approver.subject, ...approver.hops.map((h) => h.hop)]);
  if ([caller.subject, ...caller.hops.map((h) => h.hop)].some((key) => pairs.has(key))) return 'self';
  if (approver.client !== undefined && approver.client === caller.client) return 'self';
  if (approver.issuer !== caller.issuer) {
    const issuerless = (side: CallerKeys, other: CallerKeys): boolean => {
      const alone = new Set<string>(other.alone);
      return side.hops.some((h) => h.subjectOnly !== undefined && alone.has(h.subjectOnly));
    };
    if (issuerless(caller, approver) || issuerless(approver, caller)) return 'ambiguous';
  }
  return 'none';
}

/**
 * What rule AR reads of a hold, call or plan.
 *
 * @since v2.0 (Phase 18)
 */
export interface DecidableHold {
  /** `pending` until decided. */
  readonly status: string;
  readonly tenant?: string;
  /** The roles whose members may decide it (rule 3). */
  readonly roles: readonly string[];
  readonly callerKeys: CallerKeys;
  readonly statementDigest: Digest;
  readonly expiresAt: number;
  /** The decisions recorded so far: at most one on a call hold, one per role on a plan hold. */
  readonly decisions: readonly RecordedDecision[];
}

/**
 * Rule AR's verdict: go on (with `selfApproval`, always `false` in 2.0:
 * self-approval is refused, ADR-003 §5.2), refuse with a reason and an
 * evidence rule, or `repeat`
 * (the same decision by the same approver: answer the current status).
 *
 * @since v2.0 (Phase 18)
 */
export type RuleArVerdict =
  | { readonly ok: true; readonly selfApproval: boolean }
  | { readonly ok: false; readonly reason: KnownApprovalRefusal; readonly rule: string }
  | { readonly ok: 'repeat' };

/**
 * Rule AR's rules 1 to 4 for one actor: an approver deciding a hold (ADR-003
 * §5.2), or an operator acting on a dead letter (§5.10, the same rules with
 * the dead-letter roles in place of the approver role). Rules 1 to 3 read as
 * `not_found`; rule 4 applies only when `self` is set (an approval, and every
 * dead-letter action; never a denial). Evidence rules are named under
 * `prefix` (`approval.tenant`, `dead_letter.tenant`, ...). Pure.
 *
 * @since v2.0 (Phase 18)
 */
export function actorRules(input: {
  readonly ring: LoadedKeyRing;
  readonly actor: Principal;
  readonly role: string | undefined;
  /** The roles that may act (rule 3); no inheritance. */
  readonly roles: readonly string[];
  /** The caller's tenant as the hold records it. */
  readonly tenant: string | undefined;
  readonly callerKeys: CallerKeys;
  /** Whether rule 4 (no self-approval, no self-action) applies. */
  readonly self: boolean;
  readonly developerApprover: boolean;
  readonly selfApprovalRoles: ReadonlySet<string>;
  readonly prefix: string;
}):
  | { readonly ok: true; readonly role: string; readonly selfApproval: boolean }
  | { readonly ok: false; readonly reason: 'not_found' | 'self_approval'; readonly rule: string } {
  const { actor, role, prefix } = input;
  // 1. A verified actor; a static one only with the developer approver.
  if (!isUsablePrincipal(actor) || (actor.kind !== 'verified' && !input.developerApprover)) {
    return { ok: false, reason: 'not_found', rule: `${prefix}.not_verified` };
  }
  // 2. The same tenant, within its namespace.
  if (actor.tenant === undefined || input.tenant === undefined || actor.tenant !== input.tenant) {
    return { ok: false, reason: 'not_found', rule: `${prefix}.tenant` };
  }
  // 3. One of the roles that may act; no inheritance.
  if (role === undefined || !input.roles.includes(role)) return { ok: false, reason: 'not_found', rule: `${prefix}.role` };
  // 4. No self-approval or self-action (ADR-003 §5.2). selfApprovalRoles is internal, empty by default and not
  // configurable, so selfApproval stays false in 2.0.
  let selfApproval = false;
  if (input.self) {
    // 19-15: under the key the hold's keys were made with; a key no longer loaded fails closed as ambiguous.
    const mine = callerKeysFor(input.ring, actor, input.callerKeys);
    const overlap = mine === undefined ? 'ambiguous' : identityOverlap(mine, input.callerKeys);
    if (overlap !== 'none') {
      if (!input.selfApprovalRoles.has(role)) {
        return { ok: false, reason: 'self_approval', rule: `${prefix}.${overlap === 'ambiguous' ? 'identity_ambiguous' : 'self_approval'}` };
      }
      selfApproval = true;
    }
  }
  return { ok: true, role, selfApproval };
}

/**
 * Apply rule AR rules 1 to 6 to one decision. Pure.
 *
 * @since v2.0 (Phase 18)
 */
export function ruleAR(input: {
  readonly ring: LoadedKeyRing;
  /** The principal key ring, which keys the approver's pseudonym (`approverKey`; 19-05). */
  readonly principalRing: LoadedKeyRing;
  readonly approver: Principal;
  readonly approverRole: string | undefined;
  readonly decision: 'approve' | 'deny';
  readonly statementDigest: unknown;
  readonly hold: DecidableHold;
  readonly now: number;
  /** The deployment enabled the developer approver (a static approver principal). */
  readonly developerApprover: boolean;
  /** Internal, for MCPack's own tests: roles exempt from rule AR's rule 4 (no self-approval; ADR-003 §5.2). Empty by default and not configurable, so self-approval is refused in 2.0. */
  readonly selfApprovalRoles: ReadonlySet<string>;
}): RuleArVerdict {
  const { approver, hold } = input;
  const refuse = (reason: KnownApprovalRefusal, rule: string): RuleArVerdict => ({ ok: false, reason, rule });

  // 1 to 4: a verified approver, the same tenant, the hold's role, and no self-approval
  // (a denial of one's own call is accepted).
  const actor = actorRules({
    ring: input.ring,
    actor: approver,
    role: input.approverRole,
    roles: hold.roles,
    tenant: hold.tenant,
    callerKeys: hold.callerKeys,
    self: input.decision === 'approve',
    developerApprover: input.developerApprover,
    selfApprovalRoles: input.selfApprovalRoles,
    prefix: 'approval',
  });
  if (!actor.ok) return actor;
  const { role: approverRole, selfApproval } = actor;

  // 6, before 5: a decided hold answers already_decided (or, to a repeat, its status) even once expired.
  const key = approverKeyOf(input.principalRing, approver);
  if (hold.decisions.some((d) => d.approverKey === key && d.approverRole === approverRole && d.decision === input.decision)) {
    return { ok: 'repeat' };
  }
  if (hold.status !== 'pending' || hold.decisions.some((d) => d.approverRole === approverRole)) {
    return refuse('already_decided', 'approval.already_decided');
  }
  // 5. Pending, unexpired, and the statement the approver reviewed.
  if (input.now >= hold.expiresAt) return refuse('expired', 'approval.expired');
  if (input.statementDigest !== hold.statementDigest) return refuse('stale_statement', 'approval.stale_statement');
  return { ok: true, selfApproval };
}
