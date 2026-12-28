/**
 * What an approver sees of a hold (ADR-004 `HoldView`, decision 10; ADR-003
 * §5.2; red team RT-09, RT-10; FU-09; D-18-35).
 *
 * **One source for the statement.** The view's `statement` is rebuilt with
 * `holdStatement()` (`src/approvals/statement.ts`) from the hold record, the
 * salted digests kept in its sealed request and its plan's scope, and is
 * shown only when its digest is the one persisted on the hold
 * (`statementDigest`). So the statement an approver reviews, and may sign, is
 * exactly the one rule AR checks a decision against.
 *
 * **Shown in full, made visible.** Facts are computed when the hold is
 * created, in display form: the target in full, each element or part as its
 * own fact (a composite target's parts labelled by argument, `target.repo`
 * and `target.branch`, never joined), the measure with its unit, the effect,
 * `mixedScript` (FU-09) and `nonAscii`. The view shows them as the statement
 * holds them. Every other string it shows has its control, BiDi and other
 * invisible characters written as visible `\u{…}` escapes (`src/display.ts`):
 * the requester's fields, the plan's targets, the agent's own words
 * (`agentStatement`: the plan goal, labelled as the agent's and never a fact)
 * and `requestDisplay`. Three things stay exact on purpose, and none is for
 * rendering: `request`, so `statement.requestDigest` can be recomputed from
 * it and `requestSalt`; `requesterExact`, present only when escaping changed
 * a requester field, so `statement.requesterDigest` can be recomputed from it
 * and `requesterSalt` (otherwise `requester` itself recomputes it); and
 * `statement`, so `statementDigest` can be recomputed and the statement
 * signed.
 *
 * **While pending.** The request, the requester and their salts come from the
 * hold's sealed request and are shown only while the hold is pending and its
 * statement verified (a dead letter's are shown only to the dead-letter role,
 * in `DeadLetterView`). Once the sealed request is gone (a final hold), the
 * view keeps the status, the statement digest, the decision and any refusal;
 * the statement can't be rebuilt any more.
 *
 * **Only what is on disk.** A view is read without what this copy only has
 * queued: a decision that may never be written is not shown, so a hold whose
 * decision was answered `journal_unavailable` is still `pending`, with its
 * statement and its request, and a connector presents it again.
 *
 * **Truncation only shrinks** ({@link fitFacts}).
 *
 * Differences from ADR-004 v0 (change log, D-18-14): `holdId`, `kind` and
 * `tool` are new, so an entry names its hold when the statement is gone;
 * `statement` is optional for that reason; `plan` is null for a hold on a tool
 * that needs no plan, or when the plan is gone; a plan hold's `decided` is its
 * latest role's decision; `requesterExact` is new (CTO review, round 1).
 *
 * @since v2.0 (Phase 18)
 */
import { PERSISTED_LIMITS } from '../contracts.js';
import type { Principal } from '../contracts.js';
import { keyedDigest } from '../crypto/digest.js';
import type { Digest } from '../crypto/digest.js';
import { open, sealAd } from '../crypto/seal.js';
import { canonicalise } from '../canonical.js';
import { escapeForDisplay, requestDisplay } from '../display.js';
import type { PlanView } from '../engine/risk-engine.js';
import { readStoredPrincipal, requestKeyOf } from '../holds/hold-store.js';
import type { HoldRefusal, HoldStore, ReadHold, RecordedDecision } from '../holds/hold-store.js';
import type { LoadedKeyRing } from '../keys/provider.js';
import { planKeyOf, requesterOf } from '../plans/plan-store.js';
import type { PlanHoldRecord, PlanHoldRequest, PlanRecord } from '../plans/plan-store.js';
import type { Facts, HoldStatus, TruncatedFact } from '../state/store.js';
import { openStoredRequest } from '../approvals/run.js';
import { holdStatement, statementDigestOf } from '../approvals/statement.js';
import type { HoldStatement, Requester } from '../approvals/statement.js';

/**
 * One hold as an approver sees it (ADR-004 `HoldView`). Lists show only holds
 * in the approver's tenant that the approver's roles may decide (ADR-003 §5.2
 * rules 2 and 3).
 *
 * @since v2.0 (Phase 18)
 */
export interface HoldView {
  readonly holdId: string;
  readonly kind: 'call' | 'plan';
  /** The held tool; `declare_intent` for a plan hold. */
  readonly tool: string;
  /** What the approver reviews and may sign, rebuilt from the hold. Absent once the hold's sealed request is gone. */
  readonly statement?: HoldStatement;
  /** The digest persisted on the hold: what a decision must carry. */
  readonly statementDigest: Digest;
  readonly status: HoldStatus;
  /** Who asked, as verified when the hold was created, its strings escaped: what a screen renders. Present while the hold is pending. */
  readonly requester?: Requester;
  /**
   * The exact `Requester` fields, present with `requester` only when escaping
   * changed at least one of them. For recomputing `statement.requesterDigest`
   * with `requesterSalt`, never for rendering; without it, `requester` is
   * exact and recomputes the digest itself.
   */
  readonly requesterExact?: Requester;
  /** With `requester`: the salt of `statement.requesterDigest`. */
  readonly requesterSalt?: string;
  /** A call hold, while pending: exactly what will run (canonical arguments, reserved arguments removed). For recomputing `statement.requestDigest`; screens render `requestDisplay`. */
  readonly request?: { readonly tool: string; readonly args: Readonly<Record<string, unknown>> };
  /** With `request`: the same request as JSON text with every invisible character written as a visible escape. */
  readonly requestDisplay?: string;
  /** With `request`: the salt of `statement.requestDigest`. */
  readonly requestSalt?: string;
  /** The hold's plan, its limits and usage, with its targets escaped; null without one. */
  readonly plan: PlanView | null;
  /** The agent's own words (the plan goal), escaped. Untrusted: labelled as the agent's, never a fact, never used in a decision. */
  readonly agentStatement?: string;
  /** True when this approver would be refused as a self-approval (ADR-003 §5.2 rule 4). */
  readonly selfApproval: boolean;
  /** The hold's latest recorded decision. */
  readonly decided?: { readonly decision: 'approve' | 'deny'; readonly approverRole: string; readonly at: number };
  readonly refusal?: HoldRefusal;
}

/**
 * A hold as the approval queue reads it, call or plan.
 *
 * @since v2.0 (Phase 18)
 */
export type ViewedHold =
  | { readonly kind: 'call'; readonly read: ReadHold }
  | { readonly kind: 'plan'; readonly key: string; readonly version: number; readonly record: PlanHoldRecord };

/**
 * What {@link holdView} builds a view from: the hold's own fields, and what
 * its sealed request and plan gave.
 *
 * @since v2.0 (Phase 18)
 */
export interface HoldViewInput {
  readonly holdId: string;
  readonly kind: 'call' | 'plan';
  readonly tool: string;
  readonly status: HoldStatus;
  readonly statementDigest: Digest;
  /** The rebuilt statement; given only when its digest is `statementDigest`. */
  readonly statement?: HoldStatement;
  /** The caller as verified and the requester salt (from the sealed request). */
  readonly caller?: { readonly principal: Principal; readonly salt: string };
  /** A call hold's canonical request and its salt (from the sealed request). */
  readonly request?: { readonly tool: string; readonly args: Readonly<Record<string, unknown>>; readonly salt: string };
  readonly plan?: PlanRecord;
  readonly selfApproval: boolean;
  readonly decided?: RecordedDecision;
  readonly refusal?: HoldRefusal;
}

/** How a view is read. */
const ON_DISK = Object.freeze({ fresh: true, onDisk: true });

/** The requester's identity fields, each string escaped for display. */
function displayRequester(principal: Principal): Requester {
  return Object.freeze({
    kind: principal.kind,
    issuer: escapeForDisplay(principal.issuer),
    subject: escapeForDisplay(principal.subject),
    ...(principal.clientId === undefined ? {} : { clientId: escapeForDisplay(principal.clientId) }),
    delegation: Object.freeze(
      principal.delegation.map((hop) =>
        Object.freeze({
          subject: escapeForDisplay(hop.subject),
          ...(hop.issuer === undefined ? {} : { issuer: escapeForDisplay(hop.issuer) }),
        }),
      ),
    ),
  });
}

/** The requester exactly as its digest covers it (`requesterOf`, the one shape holds digest), frozen. */
function exactRequester(principal: Principal): Requester {
  const requester = requesterOf(principal) as unknown as Requester;
  return Object.freeze({ ...requester, delegation: Object.freeze(requester.delegation.map((hop) => Object.freeze({ ...hop }))) });
}

/**
 * The requester's display form, with its exact form when escaping changed
 * anything (the `request` / `requestDisplay` pattern).
 */
function requesterParts(principal: Principal): { readonly requester: Requester; readonly requesterExact?: Requester } {
  const shown = displayRequester(principal);
  const exact = exactRequester(principal);
  return canonicalise(shown) === canonicalise(exact) ? { requester: shown } : { requester: shown, requesterExact: exact };
}

/** The plan as an approver sees it: limits and usage per tool, targets escaped. */
function displayPlan(plan: PlanRecord): PlanView {
  const targets: Record<string, readonly string[]> = {};
  for (const tool of Object.keys(plan.targets)) targets[tool] = Object.freeze(plan.targets[tool]!.map(escapeForDisplay));
  return Object.freeze({
    id: plan.id,
    tools: plan.tools,
    limits: plan.limits,
    used: plan.used,
    targets: Object.freeze(targets),
    expiresAt: plan.expiresAt,
  });
}

/**
 * Build a hold's view from what was read. Pure and frozen. The request and
 * the requester appear only while the hold is pending and its statement is
 * verified; the plan goal appears only labelled as the agent's.
 *
 * @since v2.0 (Phase 18)
 */
export function holdView(input: HoldViewInput): HoldView {
  const shown = input.status === 'pending' && input.statement !== undefined;
  const { caller, request, plan, decided } = input;
  return Object.freeze({
    holdId: input.holdId,
    kind: input.kind,
    tool: input.tool,
    ...(input.statement === undefined ? {} : { statement: input.statement }),
    statementDigest: input.statementDigest,
    status: input.status,
    ...(shown && caller !== undefined ? { ...requesterParts(caller.principal), requesterSalt: caller.salt } : {}),
    ...(shown && request !== undefined
      ? {
          request: Object.freeze({ tool: request.tool, args: request.args }),
          requestDisplay: requestDisplay({ tool: request.tool, args: request.args }),
          requestSalt: request.salt,
        }
      : {}),
    plan: plan === undefined ? null : displayPlan(plan),
    ...(plan === undefined ? {} : { agentStatement: escapeForDisplay(plan.goal) }),
    selfApproval: input.selfApproval,
    ...(decided === undefined
      ? {}
      : { decided: Object.freeze({ decision: decided.decision, approverRole: decided.approverRole, at: decided.at }) }),
    ...(input.refusal === undefined ? {} : { refusal: input.refusal }),
  });
}

/**
 * Read a hold's view: open its sealed request (unless it is gone, or sealed
 * under a request key this copy lacks), find its plan, rebuild its statement
 * and keep it only when its digest is the persisted one. Never throws for a
 * missing or unreadable part: that part is left out. `hold` is given as read
 * `onDisk`, as every part here is.
 *
 * @since v2.0 (Phase 18)
 */
export async function readHoldView(
  source: { readonly holds: HoldStore; readonly resource: string },
  holdId: string,
  hold: ViewedHold,
  selfApproval: boolean,
): Promise<HoldView> {
  const { holds, resource } = source;
  const ring = holds.contentKey();
  if (hold.kind === 'call') {
    const { record } = hold.read;
    const opened = await openStoredRequest(holds, holdId, hold.read, { onDisk: true });
    const stored = opened.kind === 'ok' ? opened.stored : undefined;
    const plan =
      stored === undefined || stored.planHandle === null ? undefined : await planOf(holds, ring, stored.planHandle, record.planId);
    let statement: HoldStatement | undefined;
    if (stored !== undefined && (record.planId === null || plan !== undefined)) {
      statement = verified(
        holdStatement({
          resource,
          holdId,
          hold: record,
          requestDigest: stored.requestDigest,
          requesterDigest: stored.requesterDigest,
          planScope: plan === undefined ? null : { tools: plan.tools, limits: plan.limits, targets: plan.targets, expiresAt: plan.expiresAt },
        }),
        record.statementDigest,
      );
    }
    return holdView({
      holdId,
      kind: 'call',
      tool: record.tool,
      status: record.status,
      statementDigest: record.statementDigest,
      ...(statement === undefined ? {} : { statement }),
      ...(stored === undefined
        ? {}
        : {
            caller: { principal: stored.principal, salt: stored.requesterSalt },
            request: { tool: stored.tool, args: stored.args, salt: stored.requestSalt },
          }),
      ...(plan === undefined ? {} : { plan }),
      selfApproval,
      ...(record.decided === undefined ? {} : { decided: record.decided }),
      ...(record.refusal === undefined ? {} : { refusal: record.refusal }),
    });
  }

  // A plan hold: its sealed request holds only the caller and the requester salt (ADR-003 §5.3).
  const { record, key } = hold;
  const stored = await openPlanRequest(holds, holdId, key, record);
  const found = (await holds.store.get<PlanRecord>(record.planKey, ON_DISK))?.value;
  const plan = found?.id === record.planId ? found : undefined;
  const statement =
    stored === undefined
      ? undefined
      : verified(
          holdStatement({ resource, holdId, hold: { ...record, facts: {} }, requesterDigest: stored.requesterDigest, planScope: record.planScope }),
          record.statementDigest,
        );
  const decided = record.decisions.at(-1);
  return holdView({
    holdId,
    kind: 'plan',
    tool: record.tool,
    status: record.status,
    statementDigest: record.statementDigest,
    ...(statement === undefined ? {} : { statement }),
    ...(stored === undefined ? {} : { caller: { principal: stored.principal, salt: stored.requesterSalt } }),
    ...(plan === undefined ? {} : { plan }),
    selfApproval,
    ...(decided === undefined ? {} : { decided }),
    ...(record.refusal === undefined ? {} : { refusal: record.refusal }),
  });
}

/** The statement when its digest is the persisted one, else undefined. */
function verified(statement: HoldStatement, persisted: Digest): HoldStatement | undefined {
  return statementDigestOf(statement) === persisted ? statement : undefined;
}

/** A call hold's plan, by the handle in its sealed request, when it is still the hold's. */
async function planOf(holds: HoldStore, ring: LoadedKeyRing, handle: string, planId: string | null): Promise<PlanRecord | undefined> {
  const plan = (await holds.store.get<PlanRecord>(planKeyOf(ring, handle), ON_DISK))?.value;
  return plan !== undefined && plan.id === planId ? plan : undefined;
}

/**
 * A plan hold's sealed request, opened under its associated data, its
 * principal checked again as it is read ({@link readStoredPrincipal}; draft
 * §8.1). Undefined when it is gone, sealed under a key this copy lacks, not
 * one, or its principal fails the check.
 */
async function openPlanRequest(
  holds: HoldStore,
  holdId: string,
  key: string,
  record: PlanHoldRecord,
): Promise<PlanHoldRequest | undefined> {
  const found = await holds.store.get<string>(requestKeyOf(key), ON_DISK);
  if (found === undefined || typeof found.value !== 'string') return undefined;
  try {
    const opened = JSON.parse(
      Buffer.from(open(holds.requestKey(), found.value, sealAd('request', holdId, record.contentHash))).toString('utf8'),
    ) as PlanHoldRequest;
    if (opened.v !== 1 || typeof opened.requesterSalt !== 'string' || typeof opened.requesterDigest !== 'string') return undefined;
    // Only the checked copy of the sealed principal is used (draft §8.1).
    const principal = readStoredPrincipal(opened.principal);
    return principal === undefined ? undefined : { ...opened, principal };
  } catch {
    return undefined;
  }
}

// ─── Truncation only shrinks (ADR-004 decision 10; ADR-001 §4.6; VW-2) ──────────

const FACT_LABEL = 'mcpack-fact-v1';
const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

/**
 * A fact value's truncated form (ADR-004 `TruncatedFact`): its keyed hash under
 * the content key and its UTF-8 byte length. A hold statement binds the fact
 * by this hash.
 *
 * @since v2.0 (Phase 18)
 */
export function truncatedFact(ring: LoadedKeyRing, value: string): TruncatedFact {
  return Object.freeze({ truncated: true as const, hash: keyedDigest(ring, FACT_LABEL, Buffer.from(value, 'utf8')), bytes: Buffer.byteLength(value, 'utf8') });
}

/**
 * Fit facts into `limit` bytes of JSON (default `PERSISTED_LIMITS.factsBytes`,
 * 1 KiB), the one definition of the truncation rule (ADR-004 decision 10):
 *
 * - facts that fit are returned unchanged;
 * - only a string value whose JSON is longer than its truncated form's is
 *   replaced by it ({@link truncatedFact}), longest first (ties by key), one
 *   at a time until the facts fit; so truncation never makes them bigger;
 * - a fact named in `mandatory` (the target, the measure and its unit, the
 *   effect) is never truncated;
 * - undefined when they still don't fit: the call is denied, not held.
 *
 * Hold admission computes only mandatory facts today (18-10), so there this
 * rule reduces to "deny over 1 KiB"; an optional fact goes through it.
 *
 * @since v2.0 (Phase 18)
 */
export function fitFacts(
  facts: Readonly<Record<string, string | number | boolean>>,
  mandatory: ReadonlySet<string>,
  ring: LoadedKeyRing,
  limit: number = PERSISTED_LIMITS.factsBytes,
): Facts | undefined {
  const out: Record<string, string | number | boolean | TruncatedFact> = { ...facts };
  if (jsonBytes(out) <= limit) return Object.freeze(out);
  const candidates = Object.keys(facts)
    .filter((key) => !mandatory.has(key) && typeof facts[key] === 'string')
    .map((key) => ({ key, value: facts[key] as string, short: truncatedFact(ring, facts[key] as string) }))
    .filter((c) => jsonBytes(c.value) > jsonBytes(c.short))
    .sort((a, b) => jsonBytes(b.value) - jsonBytes(a.value) || (a.key < b.key ? -1 : 1));
  for (const candidate of candidates) {
    out[candidate.key] = candidate.short;
    if (jsonBytes(out) <= limit) return Object.freeze(out);
  }
  return undefined;
}
