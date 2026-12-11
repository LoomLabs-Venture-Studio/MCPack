/**
 * Stage 8: hold admission (ADR-003 §1, §5.1, §5.3; ADR-004 decision 12;
 * D-18-02, D-18-20, D-18-29 G10).
 *
 * A call the engine holds is admitted as a hold, or denied with the generic
 * refusal, in this order:
 *
 * 1. **Approver role.** The engine's `Decision.hold.approverRole`, else the
 *    tool's `hold.approverRole`. With neither, nobody could approve it: denied
 *    (`hold.no_approver`, AP-7).
 * 2. **Held-request limit.** The canonical `{tool, args}` must fit
 *    `PERSISTED_LIMITS.heldRequestBytes` (8 KiB) before sealing; a larger one
 *    is denied, not held, with the evidence fact `hold.request_too_large`
 *    (H-13). A configurable limit comes with the Phase 19 journal.
 * 3. **Mandatory facts** (ADR-004 decision 10, VW-3): the target in full
 *    (canonical, every element or part, invisible characters escaped), the
 *    measure with its unit, the effect, the cumulative usage in the window,
 *    `mixedScript` (FU-09) and `nonAscii` (any character outside ASCII, which
 *    also flags a whole-word look-alike in one other script; R1-A-11). Every
 *    fact is mandatory, so none is truncated;
 *    facts over `factsBytes` (1 KiB) are denied (`hold.facts_unshowable`).
 * 4. **Record sizes** (RA-10): the worst-case `authorized` record (this call's
 *    raw arguments, principal and facts, plus a maximum-size attestation,
 *    approver fields and fired rules), the hold record with the maximum
 *    execution history, and the sealed request must each fit the 16 KiB record
 *    limit; otherwise denied (`record_too_large`).
 * 5. **Dedupe.** The same principal, plan and keyed content hash while a hold
 *    is pending returns that hold. A hit on a hold past its expiry moves it to
 *    `expired` in the batch that creates the new hold (H-5).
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
import { DEFAULT_APPROVER_RESOURCE, holdStatement, jsonDigest, statementDigestOf } from '../approvals/statement.js';
import { canonicalise } from '../canonical.js';
import { PERSISTED_LIMITS } from '../contracts.js';
import type { Digest, KeyedDigest } from '../crypto/digest.js';
import { seal, sealAd, SealLimitError } from '../crypto/seal.js';
import { escapeForDisplay, hasNonAscii, isMixedScript } from '../display.js';
import type { Decision } from '../engine/risk-engine.js';
import type { AdmissionLimits } from '../rulebook/types.js';
import type { NormalisedRulebook, NormalisedToolRule } from '../rulebook/types.js';
import { limitsFor, pruneDeployment, EMPTY_DEPLOYMENT, EMPTY_USER } from '../plans/admission.js';
import type { DeploymentAdmission, UserAdmission } from '../plans/admission.js';
import {
  DEPLOYMENT_ADMISSION_KEY as DEPLOYMENT_KEY,
  personDigest,
  principalDigest,
  requesterOf,
  userAdmissionKeyOf,
} from '../plans/plan-store.js';
import type { EvidenceProfile } from '../evidence/profile.js';
import { genericRefusal } from '../pipeline/refusals.js';
import type { StagedCall } from '../pipeline/stages.js';
import { targetOfCall, pointerTokens } from '../rulebook/target.js';
import { buildCallerEvidence, buildHoldEvent, commitDenied, evidenceKey, toolRefOf, withRecords } from '../state/records.js';
import type { EvidenceRecord, Facts, HoldEvent, StateStore } from '../state/store.js';
import { CARRIED_KEY } from '../journal/chain.js';
import { retiredRing } from '../keys/provider.js';
import type { LoadedKeyRing } from '../keys/provider.js';
import { carriedIds } from '../journal/compaction.js';
import {
  callerKeysOf,
  contentHashOf,
  dedupeKeyOf,
  holdKeyOf,
  mintHoldId,
  requestKeyOf,
} from './hold-store.js';
import type { CallHoldRecord, DedupeEntry, HoldStore, ReadHold, StoredRequest } from './hold-store.js';

/** Default hold lifetime when nobody decides it; never later than the plan's expiry. */
export const DEFAULT_HOLD_TTL_MS = 24 * 3600 * 1000;
/** Compare-and-set attempts before the generic refusal. */
const CAS_ATTEMPTS = 8;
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
}

const utf8 = (text: string): Uint8Array => Buffer.from(text, 'utf8');
const bytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');
/**
 * A record's size as the journal writer measures it against `recordBytes`:
 * the UTF-8 of `JSON.stringify([key, value])`, its key included (`recordBytes`
 * in src/journal/file-store.ts). Admission checks the sealed request at its
 * real size, and the hold and authorized records at their worst case, this
 * way, so a call over the limit is refused here and the writer never refuses
 * a batch about it (20-07a, 20-07b). The authorized estimate leaves the
 * upstream stamp of proxy and wrap mode (at most 78 bytes) to its slack,
 * measured at 3,234 bytes; the hold estimate's slack covers role names that
 * JSON escapes (test/admission.test.ts).
 */
const recordBytesOf = (key: string, value: unknown): number => bytesOf([key, value]);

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

/** The largest keyed digest and digest the records can hold (sha512). */
const MAX_KEYED: KeyedDigest = `hmac-sha512:${'k'.repeat(32)}:${'0'.repeat(128)}`;
const MAX_DIGEST: Digest = `sha512:${'0'.repeat(128)}`;
const MAX_ID = 'x'.repeat(PERSISTED_LIMITS.ruleIdBytes);
const MAX_RULES = Array.from({ length: PERSISTED_LIMITS.rulesFired }, () => MAX_ID);

/** The worst-case `authorized` record of this call (ADR-003 §5.1; RA-10): its tool as the longer of a name and a hashed name, the longest role, the arguments as under `raw`. */
function worstAuthorized(call: StagedCall, facts: Record<string, unknown>, policyHash: Digest): EvidenceRecord {
  return buildCallerEvidence({
    ts: Number.MAX_SAFE_INTEGER,
    phase: 'authorized',
    decisionId: `${call.decisionId}.authorized`,
    principalKey: MAX_KEYED,
    role: 'r'.repeat(PERSISTED_LIMITS.roleBytes),
    delegation: call.principal.delegation.map((hop) => JSON.stringify([hop.issuer ?? null, hop.subject])),
    tool: MAX_KEYED,
    toolBytes: Number.MAX_SAFE_INTEGER,
    argHash: MAX_KEYED,
    args: call.args,
    outcome: 'allow',
    rulesFired: MAX_RULES,
    scores: Object.fromEntries(MAX_RULES.map((id, i) => [`${id.slice(1)}${i}`, Number.MAX_SAFE_INTEGER])),
    planId: MAX_ID,
    holdId: MAX_ID,
    policyHash,
    engine: { name: MAX_ID, version: MAX_ID },
    facts: facts as Facts,
    approval: {
      decision: 'approve',
      executionId: MAX_ID,
      approverKey: MAX_KEYED,
      approverRole: 'r'.repeat(PERSISTED_LIMITS.roleBytes),
      approverKind: 'verified',
      selfApproval: true,
      statementDigest: MAX_DIGEST,
      actionDigest: MAX_DIGEST,
      attestation: 'A'.repeat(PERSISTED_LIMITS.attestationBytes),
    },
  });
}

/**
 * The hold record at its largest: the maximum execution history, each with
 * its operation key (ADR-003 §5.10), a recorded decision, and every final
 * field.
 */
function worstHold(record: CallHoldRecord): CallHoldRecord {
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
      opKey: `op/${MAX_KEYED}`,
    })),
    decided: { decision: 'approve', approverKey: MAX_KEYED, approverRole: 'r'.repeat(PERSISTED_LIMITS.roleBytes), at: Number.MAX_SAFE_INTEGER },
    callerRole: 'r'.repeat(PERSISTED_LIMITS.roleBytes),
    deadLetterUntil: Number.MAX_SAFE_INTEGER,
    refusal: 'request_unreadable',
    genericAnswer: true,
    finishedAt: Number.MAX_SAFE_INTEGER,
    resultUntil: Number.MAX_SAFE_INTEGER,
    tombstoneUntil: Number.MAX_SAFE_INTEGER,
  };
}

/** Tokens in the creation-rate bucket at `now` (the plans' bucket, ADR-003 §3). */
function tokensAt(user: UserAdmission, limits: AdmissionLimits, now: number): number {
  if (user.rate.tokens < 0) return limits.burst;
  const refill = ((now - user.rate.at) * limits.perMinute) / 60_000;
  return Math.min(limits.burst, user.rate.tokens + Math.max(0, refill));
}

/**
 * A person's admission counters the switch carried under retired content keys
 * (19-15; board Q5 (a)): read only, never written.
 *
 * @since v2.0 (Phase 19)
 */
export async function carriedAdmission(store: Pick<StateStore, 'get'>, ring: LoadedKeyRing, userKey: string): Promise<UserAdmission[]> {
  if (ring.retired.length === 0) return [];
  const carried = carriedIds((await store.get(CARRIED_KEY))?.value);
  const out: UserAdmission[] = [];
  for (const retired of ring.retired) {
    const key = userAdmissionKeyOf(retiredRing(ring, retired.id)!, userKey);
    if (!carried.has(key)) continue;
    const found = await store.get<UserAdmission>(key, { fresh: true });
    if (found !== undefined) out.push(found.value);
  }
  return out;
}

/**
 * A person's admission record with the carried old ones added (19-15): every
 * listed instant counts, and the creation rate has the fewest tokens of any.
 * For decisions only.
 *
 * @since v2.0 (Phase 19)
 */
export function mergeAdmission(user: UserAdmission, older: readonly UserAdmission[], limits: AdmissionLimits, now: number): UserAdmission {
  let rate = user.rate;
  let tokens = tokensAt(user, limits, now);
  for (const old of older) {
    const t = tokensAt(old, limits, now);
    if (t < tokens) {
      tokens = t;
      rate = { tokens: t, at: now };
    }
  }
  return {
    ...user,
    open: [...user.open, ...older.flatMap((o) => o.open)],
    holds: [...user.holds, ...older.flatMap((o) => o.holds)],
    aboveCap: [...user.aboveCap, ...older.flatMap((o) => o.aboveCap)],
    unused: [...user.unused, ...older.flatMap((o) => o.unused)],
    rate,
  };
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
    user: { ...user, holds: [...holds, hold.expiresAt], rate: { tokens: tokens - 1, at: now } },
    deployment: { buckets },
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
): (call: StagedCall, decision: Decision) => Promise<CallToolResult> {
  const { rulebook, policyHash } = opts;
  const { store } = holds;
  const ttl = opts.holdTtlMs ?? DEFAULT_HOLD_TTL_MS;
  const resource = opts.approverResource ?? DEFAULT_APPROVER_RESOURCE;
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

  /** The `denied` evidence record; best effort, the answer is the same either way. */
  const deny = async (
    call: StagedCall,
    rule: string,
    facts: Record<string, string | number | boolean> | null,
  ): Promise<CallToolResult> => {
    const ring = holds.contentKey();
    const record = buildCallerEvidence({
      ts: call.now,
      phase: 'denied',
      decisionId: call.decisionId,
      ...callerOf(call),
      argHash: contentHashOf(ring, call.tool, call.canonicalArgs),
      outcome: 'deny',
      rulesFired: [rule],
      planId: call.plan?.id ?? null,
      holdId: null,
      policyHash,
      facts,
    });
    await commitDenied(store, record);
    return genericRefusal(call.decisionId);
  };

  return async (call, decision) => {
    const rule = ruleOf(call.tool);
    const approverRole = decision.hold?.approverRole ?? rule?.hold?.approverRole;
    if (approverRole === undefined) return deny(call, 'hold.no_approver', null);

    const request = { tool: call.tool, args: call.args };
    if (Buffer.byteLength(canonicalise(request), 'utf8') > PERSISTED_LIMITS.heldRequestBytes) {
      return deny(call, 'hold.request_too_large', { 'hold.request_too_large': true });
    }

    const facts = holdFacts(rule, call);
    if (facts === undefined || bytesOf(facts) > PERSISTED_LIMITS.factsBytes) {
      return deny(call, 'hold.facts_unshowable', null);
    }
    // As the writer measures it, its key included (20-07b; draft §7: never refused at the writer).
    const authorized = worstAuthorized(call, facts, policyHash);
    if (recordBytesOf(evidenceKey(authorized), authorized) > PERSISTED_LIMITS.recordBytes) {
      return deny(call, 'record_too_large', null);
    }

    const ring = holds.contentKey();
    const now = call.now;
    const planId = call.plan?.id ?? null;
    const planExpiresAt = call.plan?.expiresAt ?? null;
    const expiresAt = planExpiresAt === null ? now + ttl : Math.min(now + ttl, planExpiresAt);
    const contentHash = contentHashOf(ring, call.tool, call.canonicalArgs);
    const dedupeKey = dedupeKeyOf(ring, call.principal.budgetKey, planId, contentHash);
    const userKey = userAdmissionKeyOf(ring, call.principal.userKey);
    const limits = limitsFor(rulebook, call.role);
    const holdRules = decision.rulesFired.map((hit) => hit.id);

    for (let attempt = 0; attempt < CAS_ATTEMPTS; attempt += 1) {
      // Dedupe: an identical pending call returns the same hold.
      const entry = await store.get<DedupeEntry>(dedupeKey, { fresh: true });
      let stale: ReadHold | undefined;
      if (entry !== undefined) {
        const existing = await holds.readByKey(entry.value.holdKey, { fresh: true });
        if (existing !== undefined && existing.record.status === 'pending') {
          const existingId = holds.holdIdOf(existing.key, existing.record);
          if (now < existing.record.expiresAt) return heldResult(existingId, call.decisionId, existing.record.expiresAt);
          stale = existing;
        }
      }

      const userRec = await store.get<UserAdmission>(userKey, { fresh: true });
      const deployRec = await store.get<DeploymentAdmission>(DEPLOYMENT_KEY, { fresh: true });
      const deployment = pruneDeployment(deployRec?.value ?? EMPTY_DEPLOYMENT, now);
      // Q5 (a), 19-15: after a content-key switch, the person's carried counters under a retired key count too, until
      // they end; only the active key's record is written.
      const older = await carriedAdmission(store, ring, call.principal.userKey);
      if (older.length > 0) {
        const merged = admitCallHold(mergeAdmission(userRec?.value ?? EMPTY_USER, older, limits, now), deployment, limits, { expiresAt, now });
        if (!merged.ok) return deny(call, merged.rule, facts);
      }
      const admitted = admitCallHold(userRec?.value ?? EMPTY_USER, deployment, limits, { expiresAt, now });
      if (!admitted.ok) return deny(call, admitted.rule, facts);

      let seals;
      try {
        seals = await holds.takeSeals(2 + PERSISTED_LIMITS.attempts);
      } catch (error) {
        return deny(call, error instanceof SealLimitError ? 'hold.seal_limit' : 'hold.store_refused', facts);
      }

      const holdId = mintHoldId();
      const holdKey = holdKeyOf(ring, holdId);
      const requestRing = holds.requestKey();
      const requestSalt = randomBytes(16).toString('base64url');
      const requesterSalt = randomBytes(16).toString('base64url');
      const requester = requesterOf(call.principal);
      const stored: StoredRequest = {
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
        v: 1,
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
        alsoApprovedBy: rule?.hold?.alsoApprovedBy ?? [],
        callerKeys: callerKeysOf(ring, call.principal),
        holdRules,
        ...(call.principal.tenant === undefined ? {} : { tenant: call.principal.tenant }),
        createdAt: now,
        expiresAt,
        facts,
        statementDigest,
        executions: [],
        sealedId,
        dedupeKey,
        sealKeyId: seals.keyId,
        sealKeyCheck: seals.checkValue,
        resultSeals: seals.remaining,
      };
      if (
        recordBytesOf(holdKey, worstHold(record)) > PERSISTED_LIMITS.recordBytes ||
        recordBytesOf(requestKeyOf(holdKey), sealedRequest) > PERSISTED_LIMITS.recordBytes
      ) {
        return deny(call, 'record_too_large', facts);
      }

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
        [dedupeKey]: { holdKey } satisfies DedupeEntry,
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
      evidence.push(
        buildCallerEvidence({
          ts: now,
          phase: 'held',
          decisionId: call.decisionId,
          ...callerOf(call),
          argHash: contentHash,
          outcome: 'hold',
          rulesFired: holdRules,
          planId,
          holdId,
          policyHash,
          engine: decision.engine,
          facts,
        }),
      );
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
        .commit(withRecords({ expect, put, notAfter: expiresAt }, { evidence, events }))
        .catch(() => ({ ok: false as const, conflict: 'error' }));
      if (committed.ok) return heldResult(holdId, call.decisionId, expiresAt);
      if (committed.conflict.startsWith('version:')) continue;
      return deny(call, committed.conflict === 'record_too_large' ? 'record_too_large' : 'hold.store_refused', facts);
    }
    return deny(call, 'hold.store_contention', facts);
  };
}
