/**
 * Stage 8: hold admission (ADR-003 §1, §5.1, §5.3; ADR-004 decision 12;
 * D-18-02, D-18-20, D-18-29 G10).
 *
 * A call the engine holds is admitted as a hold, or denied with the generic
 * refusal, in this order:
 *
 * 1. **Rule count** (A-29). The rules of every holding engine, counted on
 *    their full lists before any cap of 16 (`engineHitsOf`): more than 16
 *    distinct IDs in the union is denied `hold.too_many_rules` before
 *    anything is sealed or stored.
 * 2. **Approver role.** Each holder's `Decision.hold.approverRole`, else the
 *    tool's `hold.approverRole`. A holder with neither: nobody could approve
 *    it, denied (`hold.no_approver`, AP-7). Holders whose roles differ: denied
 *    (`hold.approvers_incompatible`, 21A-16a); the same role gives one hold.
 * 3. **Held-request limit.** The canonical `{tool, args}` must fit
 *    `PERSISTED_LIMITS.heldRequestBytes` (8 KiB), and the principal
 *    `heldPrincipalBytes` (2,048 bytes of JSON), before sealing; a larger one
 *    is denied, not held, with the evidence fact `hold.request_too_large`
 *    (H-13, A-29).
 * 4. **Mandatory facts** (ADR-004 decision 10, VW-3): the target in full
 *    (canonical, every element or part, invisible characters escaped), the
 *    measure with its unit, the effect, the cumulative usage in the window,
 *    `mixedScript` (FU-09) and `nonAscii` (any character outside ASCII, which
 *    also flags a whole-word look-alike in one other script; R1-A-11). Every
 *    fact is mandatory, so none is truncated;
 *    facts over `factsBytes` (1 KiB) are denied (`hold.facts_unshowable`).
 * 4a. **Record sizes** (A-23; contracts draft 5.3, "At hold admission"): the
 *    `held` record, built as it will be written and fitted by steps 1 to 5 of
 *    the fitting order (`cut` says what went), and the run's `authorized`
 *    record at its largest (the tool, the arguments under `raw`, the facts,
 *    `hold.run`, the hold's ID, the upstream, the largest approval) are
 *    measured as the writer will, and a call whose record won't fit is
 *    denied (`record_too_large`). The sealed request and the stored hold at
 *    its largest are guards: within the bounds above they always fit.
 * 5. **Dedupe.** The same principal, plan and keyed content hash while a hold
 *    is pending returns that hold, once it is on disk; until then, past the
 *    durable wait, the answer is the first call's (`UNAVAILABLE`). A hit on a
 *    hold past its expiry moves it to `expired` in the batch that creates the
 *    new hold (H-5).
 * 6. **Admission limits:** pending holds per person (plan holds included,
 *    shared record with 18-08), the creation rate, the deployment-wide cap.
 * 7. **Seals:** one for the request, one for the sealed hold ID, and one per
 *    possible execution's result (`PERSISTED_LIMITS.attempts`), all or
 *    nothing; denied when they can't all be had (`hold.seal_limit`).
 *
 * One compare-and-set batch then writes the hold (`pending`), its sealed
 * request, the dedupe entry, the admission records, the `held` evidence record
 * and the `hold.created` outbox event (D-18-08). The answer is `HeldResult`
 * with the fixed `HELD:` text. Expiry: the server's hold lifetime (default
 * 24 h), never later than the plan's expiry.
 *
 * The hold's statement digest is computed here, once, from the record, the
 * salted request and requester digests and the plan's scope
 * (`src/approvals/statement.ts`, 18-11), and persisted on the hold; rule AR
 * checks every decision against it.
 *
 * @since v2.0 (Phase 18)
 */
import { randomBytes } from 'node:crypto';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { whetherOnDisk } from '../approvals/on-disk.js';
import { DEFAULT_APPROVER_RESOURCE, holdStatement, jsonDigest, statementDigestOf } from '../approvals/statement.js';
import { canonicalise } from '../canonical.js';
import { PERSISTED_LIMITS } from '../contracts.js';
import type { Digest, KeyedDigest } from '../crypto/digest.js';
import { NONCE_BYTES, seal, sealAd, SealLimitError, TAG_BYTES } from '../crypto/seal.js';
import type { SealedBlob } from '../crypto/seal.js';
import { escapeForDisplay, hasNonAscii, isMixedScript } from '../display.js';
import type { Decision } from '../engine/risk-engine.js';
import type { AdmissionLimits } from '../rulebook/types.js';
import type { NormalisedRulebook, NormalisedToolRule } from '../rulebook/types.js';
import {
  DEFAULT_UNUSED_BURST,
  limitsFor,
  mergeAdmission,
  pruneCarried,
  pruneDeployment,
  withMergedBalance,
  EMPTY_DEPLOYMENT,
  EMPTY_USER,
} from '../plans/admission.js';
import type { DeploymentAdmission, UserAdmission } from '../plans/admission.js';
import { createAdmissionLine } from '../plans/admission-line.js';
import type { AdmissionLine, AdmissionPlace } from '../plans/admission-line.js';
import {
  carriedAdmission,
  DEPLOYMENT_ADMISSION_KEY as DEPLOYMENT_KEY,
  personDigest,
  principalDigest,
  requesterOf,
  userAdmissionKeyOf,
} from '../plans/plan-store.js';
import type { EvidenceProfile } from '../evidence/profile.js';
import type { UpstreamBinding } from '../manifest/fingerprint.js';
import { genericRefusal, unavailable } from '../pipeline/refusals.js';
import { commitUnresolved, neverWrittenRule, rejectionConflict } from '../evidence/buffer.js';
import type { StagedCall } from '../pipeline/stages.js';
import { forwardingNothing, holdRulesOf } from '../pipeline/stages.js';
import { metaEvidenceOf } from '../meta/evidence.js';
import { targetOfCall, pointerTokens } from '../rulebook/target.js';
import { buildCallerEvidence, buildHoldEvent, commitDenied, committedBytesOf, fitRecord, recordBytesOf, toolRefOf, withRecords } from '../state/records.js';
import type { FitResult } from '../state/records.js';
import type { ApprovalEvidence, MetaEvidence } from '../contracts.js';
import type { CallerEvidenceRecord, EvidenceRecord, HoldEvent } from '../state/store.js';
import type { LoadedKeyRing } from '../keys/provider.js';
import {
  callerKeysOf,
  contentHashOf,
  dedupeKeyOf,
  holdersOf,
  holdKeyOf,
  holdMembersOf,
  holdRulesDigestOf,
  holderRole,
  holdUnionSize,
  memberOf,
  mintHoldId,
  requestKeyOf,
} from './hold-store.js';
import type { CallHoldRecord, DedupeEntry, EngineRun, HoldStore, ReadHold, StoredRequest } from './hold-store.js';

/** Default hold lifetime when nobody decides it; never later than the plan's expiry. */
export const DEFAULT_HOLD_TTL_MS = 24 * 3600 * 1000;
const BUCKET_MS = 3600 * 1000;

/**
 * The fixed `HELD:` text (ADR-003 §5.1), with the hold ID and decision ID.
 *
 * @since v2.0 (Phase 18)
 */
export function heldText(holdId: string, decisionId: string): string {
  return (
    'HELD: This call needs a person\'s approval before it runs. Do not call it again to retry. ' +
    'If it is approved, MCPack runs it by itself, never more than once. To get the outcome, call the same tool again ' +
    `with only the hold_id argument set to ${holdId}. That returns the stored result and never runs the call a second time. ` +
    `(decision ${decisionId})`
  );
}

/**
 * ADR-004 `HeldResult` on the wire: its JSON as one text item, not an error.
 *
 * @since v2.0 (Phase 18)
 */
export function heldResult(holdId: string, decisionId: string, expiresAt: number, message?: string): CallToolResult {
  const body = {
    status: 'held' as const,
    hold_id: holdId,
    decision: decisionId,
    message: message ?? heldText(holdId, decisionId),
    expires_at: new Date(expiresAt).toISOString(),
  };
  return { content: [{ type: 'text', text: JSON.stringify(body) }] };
}

/** What hold admission is built from. */
export interface HoldAdmissionOptions {
  readonly rulebook: NormalisedRulebook | undefined;
  readonly policyHash: Digest;
  /** Hold lifetime (default 24 h). */
  readonly holdTtlMs?: number;
  /** The approver API's resource identifier, which hold statements name (default {@link DEFAULT_APPROVER_RESOURCE}). */
  readonly approverResource?: string;
  /** What evidence records may disclose (19-05); default `'facts'`. Under `'raw'`, `held` and `denied` records carry the arguments. */
  readonly evidenceProfile?: EvidenceProfile;
  /**
   * The deployment's configured role names. The longest by its JSON form stands for the approver's role when a hold's
   * later records are sized (contracts draft 5.3, "At hold admission" 5), and for the roles of the stored hold's
   * guard. Optional; the rulebook's and the hold's own roles always count.
   */
  readonly roles?: readonly string[];
  /** This copy's upstreams: every new hold is bound to its tool's (21B draft §5.5), read on every use. Default none (`null`). */
  binding?(): UpstreamBinding;
  /** The turns at the admission records, which plans take too ({@link createAdmissionLine}). Default: a line of its own. */
  readonly line?: AdmissionLine;
}

const utf8 = (text: string): Uint8Array => Buffer.from(text, 'utf8');
const bytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');
// Admission checks the sealed request at its real size and the stored hold at its worst case, as the writer measures
// them (`recordBytesOf`, its key included), and the `held` and run `authorized` records through `committedBytesOf`
// (the store's upstream stamp and evidence profile applied), so a call over the limit is refused here and the writer
// never refuses a batch about it (20-07a, 20-07b, 21A-07b). The hold estimate's slack covers role names that JSON
// escapes (test/admission.test.ts).

/** The mandatory facts of a held call (ADR-004 decision 10), or undefined when the target can't be read. */
export function holdFacts(rule: NormalisedToolRule | undefined, call: StagedCall): Record<string, string | number | boolean> | undefined {
  const facts: Record<string, string | number | boolean> = {};
  if (rule?.effect !== undefined) facts.effect = escapeForDisplay(rule.effect);
  if (rule?.measure !== undefined) {
    facts.measure = call.measure;
    facts.unit = escapeForDisplay(rule.measure.unit);
  }
  const usage = call.usage;
  const used =
    usage?.target !== undefined && usage.target.length > 0
      ? Math.max(...usage.target.map((t) => t.usedInWindow))
      : (usage?.usedInWindow ?? 0);
  if (usage !== undefined) facts.cumulative = used + call.measure;
  const target = rule?.target;
  if (target !== undefined) {
    const read = targetOfCall(target, call.args);
    if (!read.ok) return undefined;
    let mixed = false;
    let nonAscii = false;
    if (Array.isArray(target.arg)) {
      // A composite target: one fact per part, labelled by its argument (D-18-35).
      const parts = read.parts!;
      (target.arg as readonly string[]).forEach((pointer, i) => {
        const tokens = pointerTokens(pointer)!;
        facts[`target.${tokens.join('.')}`] = escapeForDisplay(parts[i]!);
        mixed ||= isMixedScript(parts[i]!);
        nonAscii ||= hasNonAscii(parts[i]!);
      });
    } else if (target.each) {
      read.keys.forEach((key, i) => {
        facts[`target.${i}`] = escapeForDisplay(key);
        mixed ||= isMixedScript(key);
        nonAscii ||= hasNonAscii(key);
      });
    } else {
      facts.target = escapeForDisplay(read.keys[0]!);
      mixed = isMixedScript(read.keys[0]!);
      nonAscii = hasNonAscii(read.keys[0]!);
    }
    facts.mixedScript = mixed;
    facts.nonAscii = nonAscii;
  }
  return facts;
}

/** The largest keyed digest the stored hold can hold (sha512). */
const MAX_KEYED: KeyedDigest = `hmac-sha512:${'k'.repeat(32)}:${'0'.repeat(128)}`;
const MAX_ID = 'x'.repeat(PERSISTED_LIMITS.ruleIdBytes);

/** A keyed digest at its longest in 2.0 (`hmac-sha384` with a 32-character key ID, 141 bytes; a later method re-runs the vectors). */
const LONGEST_KEYED: KeyedDigest = `hmac-sha384:${'k'.repeat(32)}:${'0'.repeat(96)}`;
/** An unkeyed digest at its longest in 2.0 (`sha384`, 103 bytes). */
const LONGEST_DIGEST: Digest = `sha384:${'0'.repeat(96)}`;
/** A dead-letter execution ID at its longest (`PERSISTED_LIMITS`-sized: MCPack mints 26 characters, an operator names at most 64). */
const LONGEST_EXECUTION_ID = 'x'.repeat(64);

/**
 * The role with the longest JSON form among `names` (the first of equals): what a worst-case record carries where a
 * configured role could stand (contracts draft 5.3).
 */
function longestRole(names: readonly (string | null | undefined)[]): string {
  let best = '';
  let bestBytes = -1;
  for (const name of names) {
    if (name === null || name === undefined) continue;
    const bytes = bytesOf(name);
    if (bytes > bestBytes) {
      best = name;
      bestBytes = bytes;
    }
  }
  return best;
}

/**
 * The largest `ApprovalEvidence` a hold's run can carry (contracts draft 5.3, "At hold admission" 5): a re-dispatch with
 * both execution IDs, the longest configured role as the approver's, two digests and a 4,096-byte attestation.
 */
function largestApproval(approverRole: string): ApprovalEvidence {
  return {
    decision: 'redispatch',
    executionId: LONGEST_EXECUTION_ID,
    newExecutionId: LONGEST_EXECUTION_ID,
    approverKey: LONGEST_KEYED,
    approverRole,
    approverKind: 'verified',
    selfApproval: false,
    statementDigest: LONGEST_DIGEST,
    actionDigest: LONGEST_DIGEST,
    attestation: 'A'.repeat(PERSISTED_LIMITS.attestationBytes),
  };
}

/**
 * The hold record at its largest: the maximum execution history, each with
 * its operation key (ADR-003 §5.10), a recorded decision, and every final
 * field, with `role` (the longest configured role by its JSON form) as the
 * caller's and the approver's. At admission a guard; {@link holdFitBytes} proves it at startup (21A-16a).
 */
function worstHold(record: CallHoldRecord, role: string): CallHoldRecord {
  return {
    ...record,
    status: 'uncertain',
    executions: Array.from({ length: PERSISTED_LIMITS.attempts }, (_, i) => ({
      id: MAX_ID,
      attempt: i + 1,
      startedAt: Number.MAX_SAFE_INTEGER,
      reservedAt: Number.MAX_SAFE_INTEGER,
      deadline: Number.MAX_SAFE_INTEGER,
      outcome: 'settled_not_done' as const,
      errorClass: 'handler_timeout' as const,
      finishedAt: Number.MAX_SAFE_INTEGER,
      notSent: true as const,
      httpStatus: 599,
      opKey: `op/${MAX_KEYED}`,
    })),
    decided: { decision: 'approve', approverKey: MAX_KEYED, approverRole: role, at: Number.MAX_SAFE_INTEGER },
    callerRole: role,
    deadLetterUntil: Number.MAX_SAFE_INTEGER,
    refusal: 'request_unreadable',
    genericAnswer: true,
    finishedAt: Number.MAX_SAFE_INTEGER,
    resultUntil: Number.MAX_SAFE_INTEGER,
    tombstoneUntil: Number.MAX_SAFE_INTEGER,
  };
}

/** A hold's key in the store: `hold/` and a keyed digest. */
const WORST_HOLD_KEY = `hold/${LONGEST_KEYED}`;

/**
 * A hold record at its largest in 21A (contracts draft 5.3, "Hold limits" 4): `v: 2`, the tool's own name, the principal-derived
 * fields at the identity limits (an OAuth client, nine `alone` digests and eight hops each with its `subjectOnly`, a tenant of
 * 289 bytes), 1,024 bytes of facts, one digest and the rule's alternates; `worstHold` then adds the eight executions and every
 * final field. `role` stands for the caller's and the approver's role (the longest configured one by JSON form).
 */
function largestStoredHold(tool: string, role: string, alsoApprovedBy: readonly string[], tenant: string): CallHoldRecord {
  const hops = PERSISTED_LIMITS.delegationHops;
  const sealedId = `aes256gcm:${'k'.repeat(32)}:${'A'.repeat(Math.ceil(((12 + Buffer.byteLength(mintHoldId()) + 16) * 4) / 3))}` as CallHoldRecord['sealedId'];
  return {
    v: 2,
    kind: 'call',
    status: 'pending',
    principalKey: LONGEST_KEYED,
    userKey: LONGEST_KEYED,
    callerRole: role,
    tool,
    contentHash: LONGEST_KEYED,
    planId: `plan_${'A'.repeat(22)}`,
    planExpiresAt: Number.MAX_SAFE_INTEGER,
    policyHash: LONGEST_DIGEST,
    approverRole: role,
    alsoApprovedBy,
    callerKeys: {
      person: LONGEST_KEYED,
      subject: LONGEST_KEYED,
      issuer: LONGEST_KEYED,
      client: LONGEST_KEYED,
      alone: Array.from({ length: hops + 1 }, () => LONGEST_KEYED),
      hops: Array.from({ length: hops }, () => ({ hop: LONGEST_KEYED, subjectOnly: LONGEST_KEYED })),
    },
    holdRulesDigest: LONGEST_DIGEST,
    tenant,
    createdAt: Number.MAX_SAFE_INTEGER,
    expiresAt: Number.MAX_SAFE_INTEGER,
    // The facts at their bound: one entry of 1,024 bytes in all (a stand-in; its name is no fact's).
    facts: Object.fromEntries([['f', 'x'.repeat(PERSISTED_LIMITS.factsBytes - 8)]]),
    statementDigest: LONGEST_DIGEST,
    executions: [],
    sealedId,
    dedupeKey: `hold-dedupe/${LONGEST_KEYED}`,
    binding: LONGEST_KEYED,
    sealKeyId: 'k'.repeat(32),
    sealKeyCheck: 'A'.repeat(22),
    resultSeals: PERSISTED_LIMITS.attempts,
  };
}

/**
 * The bytes of a tool's largest stored hold, as the writer measures a record (contracts draft 5.3, "Hold limits" 4; vector
 * HS): over {@link PERSISTED_LIMITS.recordBytes} the tool's hold might not fit, which startup refuses. `roles` are the
 * deployment's role names (the longest by JSON form stands for the caller's and the approver's), `alsoApprovedBy` the rule's
 * alternates, counted even though a hold keeps them only under the rule's own role.
 */
export function holdFitBytes(tool: string, roles: readonly string[], alsoApprovedBy: readonly string[]): number {
  const role = longestRole([...roles, 'r'.repeat(PERSISTED_LIMITS.roleBytes)]);
  // The tenant at its limit, worst-escaped: a control character takes six bytes of JSON.
  const tenant = '\u0001'.repeat(PERSISTED_LIMITS.tenantBytes);
  return recordBytesOf(WORST_HOLD_KEY, worstHold(largestStoredHold(tool, role, alsoApprovedBy, tenant), role));
}

/** Tokens in the creation-rate bucket at `now` (the plans' bucket, ADR-003 §3). */
function tokensAt(user: UserAdmission, limits: AdmissionLimits, now: number): number {
  if (user.rate.tokens < 0) return limits.burst;
  const refill = ((now - user.rate.at) * limits.perMinute) / 60_000;
  return Math.min(limits.burst, user.rate.tokens + Math.max(0, refill));
}

/**
 * Admit one call hold against a person's admission record (shared with plans
 * and plan holds) and the deployment-wide record, or name the limit. Pure.
 *
 * @since v2.0 (Phase 18)
 */
export function admitCallHold(
  user: UserAdmission,
  deployment: { record: DeploymentAdmission; count: number },
  limits: AdmissionLimits,
  hold: { readonly expiresAt: number; readonly now: number },
):
  | { readonly ok: true; readonly user: UserAdmission; readonly deployment: DeploymentAdmission }
  | { readonly ok: false; readonly rule: 'hold.deployment_limit' | 'hold.rate_limit' | 'hold.pending_hold_limit' } {
  const { now } = hold;
  if (deployment.count + 1 > limits.deploymentWide) return { ok: false, rule: 'hold.deployment_limit' };
  const tokens = tokensAt(user, limits, now);
  if (tokens < 1) return { ok: false, rule: 'hold.rate_limit' };
  const holds = user.holds.filter((until) => until > now);
  if (holds.length + 1 > limits.pendingHolds) return { ok: false, rule: 'hold.pending_hold_limit' };
  const end = String(Math.ceil(hold.expiresAt / BUCKET_MS) * BUCKET_MS);
  const buckets = { ...deployment.record.buckets, [end]: (deployment.record.buckets[end] ?? 0) + 1 };
  return {
    ok: true,
    user: { ...user, holds: [...holds, hold.expiresAt], rate: { tokens: tokens - 1, at: Math.max(now, user.rate.at) } },
    deployment: { buckets },
  };
}

/** A stage 8 check that refused: its rule, the facts the `denied` record carries, and the rules recorded beside it. */
export interface HoldCheckRefusal {
  readonly refused: true;
  readonly rule: string;
  readonly facts: Record<string, string | number | boolean> | null;
  readonly also: readonly string[];
}

/** What stage 8's checks that need no stored state settled for a call that can be held. */
interface HoldChecked {
  readonly refused?: undefined;
  readonly rule: NormalisedToolRule | undefined;
  readonly ran: readonly EngineRun[];
  readonly holdRules: readonly string[];
  readonly approverRole: string;
  readonly alsoApprovedBy: readonly string[];
  readonly facts: Record<string, string | number | boolean>;
  readonly ring: LoadedKeyRing;
  readonly planId: string | null;
  readonly contentHash: KeyedDigest;
  readonly fittedHeld: FitResult;
  readonly guardRole: string;
}

/**
 * Stage 8's checks that need no stored state, in enforce's order (contracts draft 2.1 row 8, 5.3): the holders' rules
 * (`hold.too_many_rules`), their approver (`hold.no_approver`, `hold.approvers_incompatible`), the held-request bound and
 * the principal's (`hold.request_too_large`), the facts (`hold.facts_unshowable`), and the `held` record and the run's
 * `authorized` record at their largest (`record_too_large`). Hold admission runs them and goes on; a watch copy runs
 * the same ones to predict, and makes no hold (21A-17b).
 */
function createHoldChecks(holds: HoldStore, opts: HoldAdmissionOptions) {
  const { rulebook, policyHash } = opts;
  const { store } = holds;
  const ruleOf = (tool: string): NormalisedToolRule | undefined =>
    rulebook !== undefined && Object.hasOwn(rulebook.tools, tool) ? rulebook.tools[tool] : undefined;
  const raw = opts.evidenceProfile === 'raw';
  /** The caller fields of this call's records: the pseudonym (principal key), role, tool and, under `raw`, the arguments. */
  const callerOf = (call: StagedCall) => ({
    principalKey: principalDigest(holds.principalKey(), call.principal),
    role: call.role ?? null,
    ...toolRefOf(holds.contentKey(), call.tool),
    // A fresh copy of the canonical arguments, never the object the tool receives.
    ...(raw ? { args: JSON.parse(call.canonicalArgs) as unknown } : {}),
  });
  /**
   * A held or refused call's `meta` (contracts draft 3.5, 3.6): a hold forwards nothing, so `hash` is null and every key
   * the gate saw is counted in `dropped`; none when the request had no `_meta`, or under `minimal`, which drops it.
   */
  const metaOf = (call: StagedCall): { readonly meta?: MetaEvidence } =>
    call.meta === undefined || opts.evidenceProfile === 'minimal'
      ? {}
      : { meta: metaEvidenceOf(forwardingNothing(call.meta), holds.contentKey(), raw).meta };
  const refuse = (rule: string, facts: Record<string, string | number | boolean> | null, also: readonly string[] = []): HoldCheckRefusal => ({
    refused: true,
    rule,
    facts,
    also,
  });

  const check = (call: StagedCall, decision: Decision, runs?: readonly EngineRun[]): HoldChecked | HoldCheckRefusal => {
    const rule = ruleOf(call.tool);
    // Every engine that ran (stage 7 gives them all; a direct admission of one decision stands for its own engine).
    const ran: readonly EngineRun[] = runs ?? [{ member: memberOf(decision), decision }];
    const found = holdersOf(ran);
    const holders: readonly EngineRun[] = found.length > 0 ? found : [{ member: memberOf(decision), decision }];
    // The union of every holder's rule IDs, in firing order without repeats: what the approver answered (contracts
    // draft 4; a second holder's reasons are part of it), and what a watch copy predicts.
    const holdRules = holdRulesOf(holders);
    // Step 1 (A-29): the holders' rules, counted on their full lists before any cap (contracts draft 4, "Counted before
    // any cap"): a rulebook entry's sixteen conditions plus a crossed threshold are seventeen, which the engine's own
    // cut to 16 would hide, and two engines can fire 16 each. The refusal's record names the rule first, then the hits
    // the engines kept.
    if (holdUnionSize(holders) > PERSISTED_LIMITS.rulesFired) return refuse('hold.too_many_rules', null, holdRules);

    // Step 1b: every holder's role is its own `hold.approverRole`, else the rule's; one without a role can't be asked
    // (`hold.no_approver`, any holder), and holders that differ can't be asked at once (21A, A-21).
    const roleOf = holders.map((run) => holderRole(run, rule));
    const approverRole = roleOf[0];
    if (approverRole === undefined || roleOf.some((role) => role === undefined)) return refuse('hold.no_approver', null);
    if (roleOf.some((role) => role !== approverRole)) {
      return refuse('hold.approvers_incompatible', null, ran.flatMap((run) => run.decision.rulesFired.map((hit) => hit.id)));
    }
    // N6: the rule's alternates approve only a hold whose role is the rule's own; an engine-chosen role approves alone.
    const alsoApprovedBy = approverRole === rule?.hold?.approverRole ? (rule.hold.alsoApprovedBy ?? []) : [];

    // Step 2: the held-request bound, as before, and (A-29) the principal's bound, which the sealed request carries whole.
    const request = { tool: call.tool, args: call.args };
    if (
      Buffer.byteLength(canonicalise(request), 'utf8') > PERSISTED_LIMITS.heldRequestBytes ||
      bytesOf(call.principal) > PERSISTED_LIMITS.heldPrincipalBytes
    ) {
      return refuse('hold.request_too_large', { 'hold.request_too_large': true });
    }

    const facts = holdFacts(rule, call);
    if (facts === undefined || bytesOf(facts) > PERSISTED_LIMITS.factsBytes) {
      return refuse('hold.facts_unshowable', null);
    }

    const ring = holds.contentKey();
    const now = call.now;
    const planId = call.plan?.id ?? null;
    const contentHash = contentHashOf(ring, call.tool, call.canonicalArgs);

    // Step 4: the `held` record, built as it will be written and fitted by steps 1 to 5; else refused. A hold ID has one
    // length, so a probe measures what the real one will.
    const heldOf = (holdId: string): CallerEvidenceRecord =>
      buildCallerEvidence({
        ts: now,
        phase: 'held',
        decisionId: call.decisionId,
        ...callerOf(call),
        argHash: contentHash,
        outcome: 'hold',
        rulesFired: holdRules,
        ...(call.scores === undefined ? {} : { scores: call.scores }),
        planId,
        holdId,
        policyHash,
        engine: decision.engine,
        facts,
        ...metaOf(call),
      });
    const fittedHeld = fitRecord(store, heldOf(mintHoldId()), 'enforce');
    if (!fittedHeld.fits) return refuse('record_too_large', facts);

    // Step 5: the run's `authorized` record at its largest, a guard (R1 to R3: within the held-request bound it fits).
    const roles = [...(opts.roles ?? []), call.role, approverRole, ...alsoApprovedBy, rule?.deadLetter?.role, rule?.deadLetter?.overrideRole];
    const runRecord = buildCallerEvidence({
      ts: now,
      phase: 'authorized',
      decisionId: `${call.decisionId}.authorized`,
      ...callerOf(call),
      argHash: contentHash,
      outcome: 'allow',
      rulesFired: ['hold.run'],
      planId,
      holdId: mintHoldId(),
      policyHash,
      facts,
      approval: largestApproval(longestRole(roles)),
    });
    if (committedBytesOf(store, runRecord) > PERSISTED_LIMITS.recordBytes) return refuse('record_too_large', facts);
    // Step 6's role: the longest of the configured roles and a plain 64-byte one, as the guard always counted.
    const guardRole = longestRole([...roles, 'r'.repeat(PERSISTED_LIMITS.roleBytes)]);
    return { rule, ran, holdRules, approverRole, alsoApprovedBy, facts, ring, planId, contentHash, fittedHeld, guardRole };
  };

  return { check, callerOf, metaOf };
}

/** The sealed request a hold stores (everything `StoredRequest` holds), with fresh salts: what admission seals. */
function storedRequestOf(call: StagedCall, planId: string | null, policyHash: Digest): StoredRequest {
  const request = { tool: call.tool, args: call.args };
  const requestSalt = randomBytes(16).toString('base64url');
  const requesterSalt = randomBytes(16).toString('base64url');
  const requester = requesterOf(call.principal);
  return {
    v: 1,
    tool: call.tool,
    args: call.args,
    principal: call.principal,
    role: call.role ?? null,
    planId,
    planHandle: planId === null ? null : (call.planHandle ?? null),
    policyHash,
    idempotencyKey: `mcpack-idk2-${randomBytes(16).toString('base64url')}`,
    requestSalt,
    requestDigest: jsonDigest({ salt: requestSalt, request }),
    requesterSalt,
    requesterDigest: jsonDigest({ salt: requesterSalt, requester }),
  };
}

/**
 * The bytes of the sealed request's record as the writer will measure it, from its plaintext's length alone: the nonce,
 * the ciphertext (as long as the plaintext) and the tag, in base64url, behind `aes256gcm:` and the key ID, under the
 * request key (`hold-request/` and a hold's key). Nothing is sealed, so no seal is taken.
 *
 * @since v2.0 (Phase 21)
 */
export function sealedRequestBytesOf(holds: HoldStore, call: StagedCall, planId: string | null, policyHash: Digest): number {
  const plaintext = Buffer.byteLength(JSON.stringify(storedRequestOf(call, planId, policyHash)), 'utf8');
  const sealed = Math.ceil(((NONCE_BYTES + plaintext + TAG_BYTES) * 4) / 3);
  const blob = `aes256gcm:${holds.requestKey().active.id}:${'A'.repeat(sealed)}`;
  return recordBytesOf(requestKeyOf(holdKeyOf(holds.contentKey(), mintHoldId())), blob);
}

/**
 * What a watch copy's stage 8 predicts for a call enforce would hold (21A-17b; contracts draft 2.1 row 8): the first of
 * the checks that need no stored state to refuse, as a rule and the rules recorded beside it, or undefined when the hold
 * would be admitted as far as they can tell. Nothing is sealed, stored or counted: the sealed request's size is
 * computed from its plaintext, and the admission limits and the store aren't evaluated.
 *
 * @since v2.0 (Phase 21)
 */
export function createHoldPrediction(
  holds: HoldStore,
  opts: HoldAdmissionOptions,
): (call: StagedCall, decision: Decision, runs?: readonly EngineRun[]) => { readonly rule: string; readonly also: readonly string[] } | undefined {
  const { check } = createHoldChecks(holds, opts);
  return (call, decision, runs) => {
    const checked = check(call, decision, runs);
    if (checked.refused === true) return { rule: checked.rule, also: checked.also };
    if (sealedRequestBytesOf(holds, call, checked.planId, opts.policyHash) > PERSISTED_LIMITS.recordBytes) return { rule: 'record_too_large', also: [] };
    return undefined;
  };
}

/**
 * Build stage 8's hook over a hold store.
 *
 * @since v2.0 (Phase 18)
 */
export function createHoldAdmission(
  holds: HoldStore,
  opts: HoldAdmissionOptions,
): (call: StagedCall, decision: Decision, runs?: readonly EngineRun[]) => Promise<CallToolResult> {
  const { rulebook, policyHash } = opts;
  const { store } = holds;
  const ttl = opts.holdTtlMs ?? DEFAULT_HOLD_TTL_MS;
  const resource = opts.approverResource ?? DEFAULT_APPROVER_RESOURCE;
  const { check, callerOf, metaOf } = createHoldChecks(holds, opts);
  const line = opts.line ?? createAdmissionLine();

  const deniedRecord = (
    call: StagedCall,
    rule: string,
    facts: Record<string, string | number | boolean> | null,
    also: readonly string[],
  ): CallerEvidenceRecord => {
    const ring = holds.contentKey();
    return buildCallerEvidence({
      ts: call.now,
      phase: 'denied',
      decisionId: call.decisionId,
      ...callerOf(call),
      argHash: contentHashOf(ring, call.tool, call.canonicalArgs),
      outcome: 'deny',
      rulesFired: [rule, ...also],
      planId: call.plan?.id ?? null,
      holdId: null,
      policyHash,
      facts,
      ...metaOf(call),
    });
  };

  /** The `denied` evidence record; best effort, the answer is the same either way. */
  const deny = async (
    call: StagedCall,
    rule: string,
    facts: Record<string, string | number | boolean> | null,
    also: readonly string[] = [],
  ): Promise<CallToolResult> => {
    await commitDenied(store, deniedRecord(call, rule, facts, also));
    return genericRefusal(call.decisionId);
  };

  const admitAt = async (place: AdmissionPlace, call: StagedCall, decision: Decision, runs?: readonly EngineRun[]): Promise<CallToolResult> => {
    const checked = check(call, decision, runs);
    if (checked.refused === true) return deny(call, checked.rule, checked.facts, checked.also);
    const { ran, approverRole, alsoApprovedBy, facts, ring, planId, contentHash, fittedHeld, guardRole } = checked;
    const now = call.now;
    const planExpiresAt = call.plan?.expiresAt ?? null;
    const expiresAt = planExpiresAt === null ? now + ttl : Math.min(now + ttl, planExpiresAt);
    const dedupeKey = dedupeKeyOf(ring, call.principal.quotaKey, planId, contentHash);
    const userKey = userAdmissionKeyOf(ring, call.principal.userKey);
    const limits = limitsFor(rulebook, call.role);
    /** A limit's refusal, or undefined when the counts it was judged on (`expect`) never landed: then it is judged again. */
    const overLimit = async (rule: string, expect: Readonly<Record<string, number>>): Promise<CallToolResult | undefined> => {
      const committed = await commitDenied(store, deniedRecord(call, rule, facts, []), expect, (batch) => store.commit(batch, { onQueued: place.done }));
      return committed?.ok === false && committed.conflict.startsWith('version:') ? undefined : genericRefusal(call.decisionId);
    };
    /** The sealed request and the hold's record, or the rule that refuses them. */
    const make = async (): Promise<{ readonly rule: string } | { readonly rule?: undefined; readonly holdId: string; readonly holdKey: string; readonly sealedRequest: SealedBlob; readonly record: CallHoldRecord }> => {
      let seals;
      try {
        seals = await holds.takeSeals(2 + PERSISTED_LIMITS.attempts);
      } catch (error) {
        return { rule: error instanceof SealLimitError ? 'hold.seal_limit' : 'hold.store_refused' };
      }

      const holdId = mintHoldId();
      const holdKey = holdKeyOf(ring, holdId);
      const requestRing = holds.requestKey();
      const stored = storedRequestOf(call, planId, policyHash);
      const sealedRequest = seal(requestRing, utf8(JSON.stringify(stored)), sealAd('request', holdId, contentHash), seals);
      const sealedId = seal(requestRing, utf8(holdId), sealAd('request', `id:${holdKey}`, contentHash), seals);
      const tenant = call.principal.tenant;
      const statementDigest = statementDigestOf(
        holdStatement({
          resource,
          holdId,
          hold: {
            kind: 'call', tool: call.tool, contentHash, planId, policyHash, approverRole,
            ...(tenant === undefined ? {} : { tenant }), facts, createdAt: now, expiresAt,
          },
          requestDigest: stored.requestDigest,
          requesterDigest: stored.requesterDigest,
          planScope:
            call.plan === undefined
              ? null
              : { tools: call.plan.tools, limits: call.plan.limits, targets: call.plan.targets, expiresAt: call.plan.expiresAt },
        }),
      );
      const record: CallHoldRecord = {
        v: 2,
        kind: 'call',
        status: 'pending',
        // Keyed digests, never the raw keys (R1-B-6 for call holds; R1-C-4); the pseudonym under the principal key.
        principalKey: principalDigest(holds.principalKey(), call.principal),
        userKey: personDigest(ring, call.principal.userKey),
        callerRole: call.role ?? null,
        tool: call.tool,
        contentHash,
        planId,
        planExpiresAt,
        policyHash,
        approverRole,
        alsoApprovedBy,
        callerKeys: callerKeysOf(ring, call.principal),
        holdRulesDigest: holdRulesDigestOf(holdMembersOf(ran)),
        ...(call.principal.tenant === undefined ? {} : { tenant: call.principal.tenant }),
        createdAt: now,
        expiresAt,
        facts,
        statementDigest,
        executions: [],
        sealedId,
        dedupeKey,
        binding: opts.binding?.().of([call.tool]) ?? null,
        sealKeyId: seals.keyId,
        sealKeyCheck: seals.checkValue,
        resultSeals: seals.remaining,
      };
      if (
        recordBytesOf(holdKey, worstHold(record, guardRole)) > PERSISTED_LIMITS.recordBytes ||
        recordBytesOf(requestKeyOf(holdKey), sealedRequest) > PERSISTED_LIMITS.recordBytes
      ) {
        return { rule: 'record_too_large' };
      }
      return { holdId, holdKey, sealedRequest, record };
    };
    // Made once, in the first turn that gets past the limits: a further try writes the same hold.
    let made: Awaited<ReturnType<typeof make>> | undefined;

    // A turn ends once the batch is queued: the disk is waited for outside it. A batch that another writer made stale is
    // judged again, in a later turn.
    while (await place.turn()) {
      // Dedupe: an identical pending call returns the same hold.
      const entry = await store.get<DedupeEntry>(dedupeKey, { fresh: true });
      let stale: ReadHold | undefined;
      if (entry !== undefined) {
        const existing = await holds.readByKey(entry.value.holdKey, { fresh: true });
        if (existing !== undefined && existing.record.status === 'pending') {
          const existingId = holds.holdIdOf(existing.key, existing.record);
          if (now < existing.record.expiresAt) {
            // A hold that is only queued, or that another copy hasn't flushed, can still be lost: then it never was.
            place.done();
            const standing = await whetherOnDisk(store, { [existing.key]: existing.version });
            // A repeat is told the first answer's decision, which has the `held` record; none is written for this one.
            if (standing === 'on_disk') return heldResult(existingId, entry.value.decisionId ?? call.decisionId, existing.record.expiresAt);
            if (standing === 'unavailable') return unavailable(call.decisionId);
            continue;
          }
          stale = existing;
        }
      }

      const userRec = await store.get<UserAdmission>(userKey, { fresh: true });
      const deployRec = await store.get<DeploymentAdmission>(DEPLOYMENT_KEY, { fresh: true });
      const deployment = pruneDeployment(deployRec?.value ?? EMPTY_DEPLOYMENT, now);
      // Q5 (a), 19-15: after a content-key switch, the person's carried counters under a retired key count too, until
      // they end; only the active key's record is written.
      // Each is pruned at `now` first (every carried plan used), and the merged bucket is what is spent (21A-18).
      const older = pruneCarried(await carriedAdmission(store, ring, call.principal.userKey), now, DEFAULT_UNUSED_BURST);
      const own = userRec?.value ?? EMPTY_USER;
      const merged = older.length === 0 ? undefined : admitCallHold(mergeAdmission(own, older, limits, now), deployment, limits, { expiresAt, now });
      const judged = merged?.ok === false ? merged : admitCallHold(own, deployment, limits, { expiresAt, now });
      if (!judged.ok) {
        const refused = await overLimit(
          judged.rule,
          judged.rule === 'hold.deployment_limit' ? { [DEPLOYMENT_KEY]: deployRec?.version ?? 0 } : { [userKey]: userRec?.version ?? 0 },
        );
        if (refused === undefined) continue;
        return refused;
      }
      const admitted = { ...judged, user: merged?.ok === true ? withMergedBalance(judged.user, merged.user) : judged.user };

      made ??= await make();
      if (made.rule !== undefined) {
        place.done();
        return deny(call, made.rule, facts);
      }
      const { holdId, holdKey, sealedRequest, record } = made;

      const expect: Record<string, number> = {
        [holdKey]: 0,
        [requestKeyOf(holdKey)]: 0,
        [dedupeKey]: entry?.version ?? 0,
        [userKey]: userRec?.version ?? 0,
        [DEPLOYMENT_KEY]: deployRec?.version ?? 0,
      };
      const put: Record<string, unknown> = {
        [holdKey]: record,
        [requestKeyOf(holdKey)]: sealedRequest,
        [dedupeKey]: { holdKey, decisionId: call.decisionId } satisfies DedupeEntry,
        [userKey]: admitted.user,
        [DEPLOYMENT_KEY]: admitted.deployment,
      };
      const evidence: EvidenceRecord[] = [];
      const events: HoldEvent[] = [];
      if (stale !== undefined) {
        // A dedupe hit on an expired hold: expire it in this batch (LOW-5).
        const parts = holds.expireParts(holds.holdIdOf(stale.key, stale.record), stale, now, call.decisionId);
        Object.assign(expect, parts.expect);
        Object.assign(put, parts.put);
        evidence.push(parts.evidence);
        events.push(parts.event);
      }
      evidence.push(Object.freeze({ ...fittedHeld.record, holdId }) as CallerEvidenceRecord);
      events.push(
        buildHoldEvent({
          eventId: `evt_${randomBytes(16).toString('base64url')}`,
          type: 'hold.created',
          holdId,
          kind: 'call',
          status: 'pending',
          approverRole,
          at: now,
        }),
      );
      const committed = await store
        .commit(withRecords({ expect, put, notAfter: expiresAt }, { evidence, events }), { onQueued: place.done })
        .catch((error: unknown) => ({ ok: false as const, conflict: rejectionConflict(error) }));
      place.done();
      if (committed.ok) return heldResult(holdId, call.decisionId, expiresAt);
      if (committed.conflict.startsWith('version:')) continue;
      // A batch that may still land (a timed-out durable wait, a failed journal): neither a refusal nor a hold, no
      // record, no `hold_id` and no retry advice (draft 2.7, rounds 4 and 5). If it lands, it is an ordinary pending hold.
      if (commitUnresolved(committed.conflict)) return unavailable(call.decisionId);
      // Never written (D9's causes, a newer generation): refused under the cause's rule.
      return deny(call, committed.conflict === 'record_too_large' ? 'record_too_large' : (neverWrittenRule(committed.conflict) ?? 'hold.store_refused'), facts);
    }
    return deny(call, 'hold.store_contention', facts);
  };

  return async (call, decision, runs) => {
    const place = line.join(call.principal.userKey);
    try {
      return await admitAt(place, call, decision, runs);
    } finally {
      place.done();
    }
  };
}
