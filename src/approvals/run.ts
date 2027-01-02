/**
 * Run on approval (ADR-003 §5.4; ADR-004 board item 11; D-18-19).
 *
 * An approved call hold is run by the gate itself, at most once, never by
 * anything the agent sends. {@link Runner.attempt} is one pass of the checks
 * and the start batch; the approval queue calls it after rule AR and starts
 * again from check 1 whenever it answers `retry`.
 *
 * **The checks**, in order:
 *
 * 1. The hold is `pending` and not expired: rule AR, in the queue.
 * 2. The stored request opens and has the hold's keyed content hash. A
 *    request sealed under a key ID this copy lacks refuses the decision
 *    (`request_key_unavailable`); one that doesn't open or doesn't match
 *    refuses the run (`request_unreadable`).
 * 3. {@link CallerStatusCheck}, if configured (`src/approvals/caller-status.ts`):
 *    asked about the stored principal, the tool and the stored role, before
 *    the caller's turn and outside any write; `false` refuses the run
 *    (`caller_inactive`), a failure refuses the decision
 *    (`caller_check_unavailable`); an answer is reused for 30 s of that
 *    decision's retries.
 * 4. The policy hash is the hold's; the hold's own plan (its sealed
 *    `plan_handle`, never anything the agent sends) is approved, unexpired,
 *    under the current policy (`plan_expired`, `policy_changed`).
 * 5. The gate still serves the tool, and it is visible to the role the current role mapping gives the
 *    stored principal, and in the plan with its target (`tool_not_available`).
 * 6. The plan's limits and the person's rolling caps have room
 *    (`over_limits`); the reservation charges the hold's plan only. No answer names
 *    a cap (D-18-41): the approver is told `over_limits`, but when a rolling
 *    cap or a limit the agent didn't request refused it, the agent's
 *    check-back gets the generic refusal, never the over-limits hint.
 * 7. **The current rules still allow it** (`rules_changed`): the static hard
 *    rule (`forbiddenFor`), then the rule engine and the configured
 *    `RiskEngine`, on the stored request with the stored principal and role.
 *    An `allow` passes. **FU-13, strict on purpose:** a `hold` passes only
 *    when it is exactly the hold the approver answered: every engine that
 *    ran says, on its own, the same thing it said when the hold was created
 *    (`Hold.holdRulesDigest`: `null` for an engine that didn't hold, the IDs
 *    of its full list for one that did), every holder names the recorded
 *    approver role, and the holders' union is at most 16 rules (21A-16a; a
 *    `v: 1` hold has no digest and never passes). A hold for one rule more or
 *    one rule fewer, from another engine, or for another role, is a reason no
 *    person has seen, and refuses the run even though a person approved it;
 *    so does a deny. Nothing holding at the run passes. With sessions in use
 *    the rules see the person's session as it is at the run, so an approval
 *    can end because the session got worse while it waited (21C contracts §2.5).
 *    An engine error or timeout refuses the decision instead
 *    (`engine_unavailable`), and the hold stays pending.
 *
 * Checks 4 to 7 and the start batch run inside the caller's turn (D-18-46,
 * `ReservationQueue`), at the head of the line, so the caller's own live
 * calls never win them by contention; the turn ends before dispatch. **The
 * start batch** commits, under one compare-and-set on the hold, the plan and
 * every window it charges, with `notAfter` the earlier of the hold's and the
 * plan's expiry: the grant, the hold's move to `executing` with a new
 * execution, the reservation (an operation named by the execution ID), the
 * `approval` and `authorized` records (both durable before the upstream sees
 * the call, RA-5), and a `hold.decided` event. With sessions in use it also
 * joins the tool to the person's session, and expects the session that check 7
 * read. A conflict starts again from check 1.
 *
 * **A start batch that isn't on disk within the durable wait** refuses the
 * decision (`journal_unavailable`), and nothing is dispatched. It may still
 * land. This copy then settles the run at once as never sent, and never starts
 * it: whoever decided was told that the decision wasn't taken, and the checks
 * are old by then. If the copy dies first, the sweep marks the execution
 * `uncertain` at its deadline. A batch that never lands leaves the hold as it
 * was.
 *
 * **The run** has no caller connection and no caller token: a build-mode
 * handler gets the stored principal and role, `trigger: 'approval'`, the
 * hold, execution and decision IDs, the attempt, and the hold's idempotency
 * key (`mcpack-idk2-` plus 128 bits, made at hold time and kept sealed); wrap
 * mode sends the key and the execution ID in the forwarded request's `_meta`.
 *
 * **After the call**, one durable batch settles the execution and its
 * operation together, by the tool's `sideEffects` (D-18-29):
 *
 * | Outcome | `none` | `retryable`, `once` |
 * |---|---|---|
 * | a result | `completed`, stored | `completed`, stored |
 * | a tool error result | `failed`, stored, usage released | `uncertain` (`tool_error`), stored for the operator, a dead letter |
 * | no answer in the handler timeout | `failed`, usage released; no dead letter, no `hold.uncertain` | `uncertain` (`handler_timeout`), still reserved, a dead letter |
 * | never sent: a proxy upstream's call that didn't leave the gate (21B, `isNotSent`), or a start batch that landed late | `failed` with `notSent`, usage released; the hold follows the run before it | the same: no dead letter for this run |
 * | no answer at all: the connection to the tool lost mid-call, or another failure MCPack made itself (20-FIX-3, `isNoAnswer`) | `failed`, usage released; no dead letter, no `hold.uncertain` | `uncertain` (`lost_reply`), still reserved, a dead letter |
 *
 * A result that comes after the timeout settles that execution through the
 * same compare-and-set (`running` or `uncertain`, same execution); it changes
 * the hold only when that execution is the latest. If an operator settled the
 * execution first (18-12, `src/approvals/dead-letter.ts`), a late result goes
 * to evidence only, except a success after "not done": that is charged again
 * in the windows it was first charged to, even past a cap, and recorded as
 * `settlement.contradicted` (ADR-003 §5.4; red team RT-13). Nothing ever runs
 * a hold again by itself; an operator's re-dispatch is this same pass, with
 * the earlier of the plan's expiry and the dead-letter retention's end as its
 * `notAfter` (ADR-003 §5.10).
 *
 * @since v2.0 (Phase 18)
 */
import { randomBytes } from 'node:crypto';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { httpStatusOf, isNoAnswer, isNotSent, isWithheld, NOT_SENT_WORDS, STOPPED_RUN_TEXT } from '../backend.js';
import { canonicalise } from '../canonical.js';
import type { GateMode, Principal } from '../contracts.js';
import type { Digest } from '../crypto/digest.js';
import { open } from '../crypto/seal.js';
import { createRuleEngine } from '../engine/rule-engine.js';
import { runEngine, runRuleEngine } from '../engine/risk-engine.js';
import type { CallContext, Decision, PlanView, RiskEngine, RunEngineOptions } from '../engine/risk-engine.js';
import { parseKeyedDigest } from '../journal/format.js';
import { retiredRing } from '../keys/provider.js';
import type { UpstreamBinding } from '../manifest/fingerprint.js';
import { deadLetterEnded, matchesContentHash, readStoredPrincipal, requestKeyOf, sameHold } from '../holds/hold-store.js';
import type { BatchParts, CallHoldRecord, EngineRun, HoldStore, KnownExecutionErrorClass, KnownHoldRefusal, ReadHold, RecordedDecision, StoredExecution, StoredRequest } from '../holds/hold-store.js';
import { sealAd } from '../crypto/seal.js';
import { beforeTry, D9_RULES, highestScores, operationKeyOf } from '../pipeline/reserve.js';
import type { OperationRecord, Quotas, UsageChange } from '../pipeline/reserve.js';
import { CallMemo, dispatchReserved } from '../pipeline/stages.js';
import type { AnswerCheck, PlanCheck, PlanLookup, ReservationQueue, Reserved, Settlement, StagedCall } from '../pipeline/stages.js';
import { readMeasure } from '../rulebook/target.js';
import { planKeyOf } from '../plans/plan-store.js';
import type { PlanRecord } from '../plans/plan-store.js';
import type { NormalisedRulebook, NormalisedToolRule } from '../rulebook/types.js';
import { underAnotherRulebook } from '../rulebook/validate.js';
import { sessionView } from '../session/record.js';
import { buildHoldEvent } from '../state/records.js';
import type { ApprovalEvidence, ReadOptions } from '../state/store.js';
import type { CallerStatusAsk } from './caller-status.js';
import type { KnownApprovalRefusal } from './rule-ar.js';

/** Handler timeout of a run whose tool has no rulebook entry (a hold made by a configured engine). */
export const DEFAULT_RUN_TIMEOUT_MS = 30_000;
/** Past an execution's handler timeout plus this, the sweep marks it uncertain (its copy died). */
export const RUN_DEADLINE_MARGIN_MS = 5_000;

/** The fixed text stored for a `sideEffects: 'none'` run that never answered. */
export const RUN_FAILED_TEXT = 'Failed: the tool did not answer. It declares no side effects, so nothing changed.';

/** Why a run whose start batch landed late was never sent, as `NOT_SENT_WORDS` says it for an upstream's reasons. */
const STARTED_LATE_WORDS = 'the approval reached the disk too late';

/**
 * What a run's handler is told besides the call (ADR-003 §5.4; QA L12).
 *
 * @since v2.0 (Phase 18)
 */
export interface RunContext {
  readonly holdId: string;
  readonly executionId: string;
  readonly attempt: number;
  /** `mcpack-idk2-` plus 128 bits, the same on every run of the hold; never shown to the agent. */
  readonly idempotencyKey: string;
  readonly decisionId: string;
}

/**
 * What the runner is built from, once per gate.
 *
 * @since v2.0 (Phase 18)
 */
export interface RunnerOptions {
  readonly holds: HoldStore;
  readonly quotas: Quotas;
  readonly plans: PlanLookup;
  readonly rulebook: NormalisedRulebook | undefined;
  readonly policyHash: Digest;
  /** This copy's upstreams (21B draft §5.5), read on every use: a hold made for another one never runs. Default none. */
  binding?(): UpstreamBinding;
  /** `CallContext.mode`: the gate's mode (21A-09a). */
  readonly mode: GateMode;
  readonly riskEngine?: RiskEngine | undefined;
  readonly engineOptions?: RunEngineOptions | undefined;
  /** The tools this gate serves now. */
  readonly toolNames: ReadonlySet<string>;
  /** Whether the role sees the tool (the gate's stage-2 check). */
  isVisible(tool: string, role: string | undefined): boolean;
  /** The current role mapping; must not throw (the gate's fails closed: a throw or a non-string is no role). */
  roleOf(principal: Principal): string | undefined;
  /** The pipeline's per-person turns (D-18-46): the same queue. */
  readonly queue: ReservationQueue;
  /** The response hook (21C contracts §1.4), as the pipeline has it: asked once about an answer that will be stored for collection. */
  readonly checkAnswer?: AnswerCheck | undefined;
  /** Send the run to the tool with the run's handler context. */
  dispatch(call: StagedCall, run: RunContext, signal: AbortSignal): Promise<CallToolResult>;
  /**
   * Handed each run's answer at dispatch, as `dispatchReserved`'s `track`
   * (20-RV-2): settled once a late result's records are committed. The gate
   * counts it as work in flight for shutdown's step 2; {@link Runner.idle}
   * doesn't wait for it.
   */
  readonly track?: ((answered: Promise<void>, decided: Promise<void>) => void) | undefined;
  /** Gate time. */
  now(): number;
}

/**
 * One pass of the run's checks for one decision.
 *
 * @since v2.0 (Phase 18)
 */
export interface RunAttempt {
  readonly holdId: string;
  /** The hold as rule AR read it, fresh. */
  readonly hold: ReadHold;
  /** The decision's ID: its evidence records, and the handler's `decisionId`. */
  readonly decisionId: string;
  /** What the `authorized` record carries. */
  readonly approval: ApprovalEvidence;
  /** The decision as the hold records it; a re-dispatch passes none and the hold keeps its approval (18-12). */
  readonly decided?: RecordedDecision | undefined;
  /** The decision's own parts of the start batch: the grant, the `approval` record, and so on. */
  readonly parts: BatchParts;
  /** The caller-status hook for this decision (its answer reused across retries). */
  readonly status: CallerStatusAsk;
  /** Latest instant the start batch may commit; default the hold's expiry. A re-dispatch passes the plan's (18-12). */
  readonly notAfter?: number | undefined;
  /** The new execution's ID; default a fresh one. A re-dispatch names it first, so its evidence can (18-12). */
  readonly executionId?: string | undefined;
  /** How many passes of this decision came before, each lost to another change (21C contracts §2.4). */
  readonly lost?: number | undefined;
}

/**
 * The answer of one pass: check again from check 1; refuse the decision
 * without a grant (the hold stays pending); refuse the run for good with a
 * fixed reason (the decision is recorded); or the run started.
 *
 * @since v2.0 (Phase 18)
 */
export type RunVerdict =
  | { readonly kind: 'retry' }
  | { readonly kind: 'refuse'; readonly reason: KnownApprovalRefusal; readonly rule: string }
  | {
      readonly kind: 'final';
      readonly refusal: KnownHoldRefusal;
      readonly rule: string;
      /** A secret limit refused it (a cap-derived plan limit or a rolling cap): the agent's check-back gets the generic refusal (D-18-41). */
      readonly generic?: true;
    }
  | { readonly kind: 'started'; readonly executionId: string };

/**
 * The rules a final refusal's record fires: the refusal (`hold.<refusal>`),
 * then the rule that decided it, once when they are the same ID
 * (`hold.request_unreadable`).
 *
 * @since v2.0 (Phase 20)
 */
export function finalRules(verdict: { readonly refusal: KnownHoldRefusal; readonly rule: string }): readonly string[] {
  const refusal = `hold.${verdict.refusal}`;
  return verdict.rule === refusal ? [refusal] : [refusal, verdict.rule];
}

/** @since v2.0 (Phase 18) */
export interface Runner {
  attempt(input: RunAttempt): Promise<RunVerdict>;
  /** Settlements still being written (tests wait for these). */
  idle(): Promise<void>;
}

/**
 * The refusal reason of a failed plan re-check (ADR-003 §5.4 checks 4 to 6):
 * `over_limits` when the plan's limits are spent, else `plan_expired` (the
 * plan is gone, closed, expired, or not the hold's). The plan's scope, its
 * policy and the call are what they were when the hold was made, so no other
 * hint can come back here.
 */
function planRefusal(check: Extract<PlanCheck, { ok: false }> | undefined): KnownHoldRefusal {
  return check?.hint === 'over_limits' ? 'over_limits' : 'plan_expired';
}

/** A promise outcome nobody waits for. */
const ignore = (): undefined => undefined;

/** The rules a reservation is refused under when the journal can't take it: D9's causes, and a newer generation. */
const JOURNAL_RULES: ReadonlySet<string> = new Set([...Object.values(D9_RULES), 'journal.superseded']);

/** Whether a decision is `runEngine`'s fail-closed answer to an engine error or timeout. */
function engineFailed(decision: Decision): boolean {
  const only = decision.rulesFired.length === 1 ? decision.rulesFired[0]!.id : undefined;
  return only === 'engine.timeout' || only === 'engine.error';
}

/**
 * Check 2: a hold's stored request, opened under its associated data and
 * matched against the hold's tool and keyed content hash, its principal
 * checked again as it is read ({@link readStoredPrincipal}; draft §8.1).
 * `key_unavailable` when it was sealed under a key ID this copy lacks;
 * `unreadable` when it is gone, doesn't open, doesn't match, or its principal
 * fails the check. `deleted` once a dead letter's retention has ended
 * ({@link deadLetterEnded}), swept or not. The dead-letter view opens it the
 * same way (18-12); a view passes `onDisk`, so that it is the request of the
 * hold it shows.
 *
 * @since v2.0 (Phase 18)
 */
export async function openStoredRequest(
  holds: HoldStore,
  holdId: string,
  hold: ReadHold,
  opts: Pick<ReadOptions, 'onDisk'> = {},
): Promise<
  | { readonly kind: 'ok'; readonly stored: StoredRequest }
  | { readonly kind: 'key_unavailable' }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'deleted' }
> {
  if (deadLetterEnded(hold.record, holds.now())) return { kind: 'deleted' };
  const found = await holds.store.get<string>(requestKeyOf(hold.key), { ...opts, fresh: true });
  if (found === undefined || typeof found.value !== 'string') return { kind: 'unreadable' };
  const keyId = /^aes256gcm:([A-Za-z0-9_-]{1,32}):/.exec(found.value)?.[1];
  if (keyId !== undefined && holds.requestKey().byId(keyId) === undefined) return { kind: 'key_unavailable' };
  let stored: StoredRequest;
  try {
    stored = JSON.parse(Buffer.from(open(holds.requestKey(), found.value, sealAd('request', holdId, hold.record.contentHash))).toString('utf8')) as StoredRequest;
  } catch {
    // It doesn't open under its associated data (another hold's, or a result), or isn't a request.
    return { kind: 'unreadable' };
  }
  const { record } = hold;
  if (stored.tool !== record.tool || !matchesContentHash(holds.contentKey(), record.tool, canonicalise(stored.args), record.contentHash)) {
    return { kind: 'unreadable' };
  }
  // Only the checked copy of the sealed principal is used (draft §8.1).
  const principal = readStoredPrincipal(stored.principal);
  if (principal === undefined) return { kind: 'unreadable' };
  return { kind: 'ok', stored: { ...stored, principal } };
}

/**
 * Build the runner.
 *
 * @since v2.0 (Phase 18)
 */
export function createRunner(opts: RunnerOptions): Runner {
  const { holds, quotas, plans, rulebook, policyHash, queue } = opts;
  const mode = opts.mode;
  const ruleEngine = rulebook === undefined ? undefined : createRuleEngine(rulebook);
  const engines: readonly RiskEngine[] = [ruleEngine, opts.riskEngine].filter((e): e is RiskEngine => e !== undefined);
  const engineOptions = opts.engineOptions ?? {};
  const ruleOf = (tool: string): NormalisedToolRule | undefined =>
    rulebook !== undefined && Object.hasOwn(rulebook.tools, tool) ? rulebook.tools[tool] : undefined;
  const running = new Set<Promise<unknown>>();

  /**
   * The plan the call was held under, whatever its status, read under the content key both were made with (a dead letter
   * outlives a key switch, and its plan with it): through it the call is bound to every server the plan names.
   */
  const planOf = async (record: CallHoldRecord, stored: StoredRequest): Promise<PlanRecord | undefined> => {
    if (record.planId === null || stored.planHandle === null) return undefined;
    const active = holds.contentKey();
    const madeUnder = parseKeyedDigest(record.contentHash)?.keyId;
    const ring = madeUnder === undefined || madeUnder === active.active.id ? active : retiredRing(active, madeUnder);
    const plan = ring === undefined ? undefined : (await holds.store.get<PlanRecord>(planKeyOf(ring, stored.planHandle)))?.value;
    return plan?.id === record.planId ? plan : undefined;
  };

  /** Checks 4 to 7 and the start batch, inside the caller's turn. */
  const checkAndStart = async (
    input: RunAttempt,
    stored: StoredRequest,
  ): Promise<RunVerdict | { readonly kind: 'go'; readonly staged: StagedCall; readonly run: RunContext; readonly execution: StoredExecution }> => {
    const { holdId, hold } = input;
    const { record } = hold;
    const final = (refusal: KnownHoldRefusal, rule: string, generic = false): RunVerdict =>
      generic ? { kind: 'final', refusal, rule, generic: true } : { kind: 'final', refusal, rule };
    const now = opts.now();
    const rule = ruleOf(record.tool);
    const role = stored.role ?? undefined;
    const principal = stored.principal;
    const canonicalArgs = canonicalise(stored.args);
    const args = Object.freeze(JSON.parse(canonicalArgs) as Record<string, unknown>);

    // Check 7, its static part: a hard rule that now forbids the stored role. (The measure was read
    // from these arguments under this policy when the call was held; it reads the same.)
    const measure = rule === undefined ? 1 : readMeasure(rule, args);
    if (measure === undefined || (rule !== undefined && role !== undefined && rule.forbiddenFor.includes(role))) {
      return final('rules_changed', 'rules.forbidden');
    }

    const ring = holds.contentKey();
    const executionId = input.executionId ?? `exe_${randomBytes(16).toString('base64url')}`;
    const own = record.executions.map((e) => e.opKey);
    const base: StagedCall = Object.freeze({
      decisionId: input.decisionId,
      principal,
      role,
      tool: record.tool,
      args,
      canonicalArgs,
      measure,
      plan: undefined,
      now,
      operationId: executionId,
      memo: new CallMemo(),
      ...(own.length === 0 ? {} : { ownOperations: own }),
    });

    // Checks 4 to 6: the hold's own plan, by its sealed handle; nothing the agent sends picks it.
    let plan: PlanView | undefined;
    if (record.planId !== null) {
      const handle = stored.planHandle;
      const check =
        handle === null
          ? undefined
          : await plans.check({ handle, principal, role, tool: record.tool, args, measure, policyHash, now, memo: base.memo });
      if (check?.ok !== true || check.plan.id !== record.planId) {
        const failed = check?.ok === false ? check : undefined;
        return final(planRefusal(failed), failed?.rule ?? 'plan.not_the_holds', failed?.generic === true);
      }
      plan = check.plan;
    }

    // Check 6: usage and the rolling caps (the target reads as it did when the call was held).
    const read = await quotas.hooks.usage(base);
    if (!read.ok || !read.capsHaveRoom) {
      return final(read.ok ? 'over_limits' : 'rules_changed', read.ok ? 'quota.rolling_cap' : read.rule, read.ok);
    }

    // Check 7 sees the person's session as it is now, not as it was when the call was held (21C contracts §2.5), and the
    // start batch below expects it unchanged. A session that can't be read starts nothing, and the hold stays pending.
    const session = quotas.hooks.session === undefined ? undefined : await quotas.hooks.session(base);
    if (session?.ok === false) return { kind: 'refuse', reason: 'journal_unavailable', rule: session.rule };
    let context: CallContext | undefined;

    // Check 7: the rule engine, then the configured engine, on the stored request.
    if (engines.length > 0) {
      const ctx: CallContext = Object.freeze({
        decisionId: input.decisionId,
        principal,
        role,
        tool: Object.freeze({ name: record.tool, sensitive: rule?.target?.sensitive === true, needsPlan: rule?.needsPlan === true }),
        args,
        canonicalArgs,
        ...(plan === undefined ? {} : { plan }),
        ...(read.view.target === undefined ? {} : { target: read.view.target }),
        usedInWindow: read.view.usedInWindow ?? 0,
        policyHash,
        mode,
        now,
        ...(session === undefined ? {} : { session: sessionView(session.read.record, session.read.now) }),
      });
      context = ctx;
      const runs: EngineRun[] = [];
      for (const engine of engines) {
        const decision =
          engine === ruleEngine ? runRuleEngine(ruleEngine, ctx, engineOptions) : await runEngine(engine, ctx, engineOptions);
        if (engineFailed(decision)) return { kind: 'refuse', reason: 'engine_unavailable', rule: 'approval.engine_unavailable' };
        if (decision.outcome === 'deny') return final('rules_changed', 'rules.deny');
        runs.push({ member: engine === ruleEngine ? 'rules' : 'engine', decision });
      }
      // FU-13, across holders: only the very hold the approver answered passes; nothing holding passes as today.
      if (!sameHold(record, runs, rule)) return final('rules_changed', 'rules.other_hold');
    }

    const staged: StagedCall = Object.freeze({
      ...base,
      plan,
      ...(plan === undefined ? {} : { planHandle: stored.planHandle! }),
      usage: read.view,
      ...(session === undefined ? {} : { session: session.read }),
      ...(opts.checkAnswer === undefined ? {} : { context }),
    });

    // The start batch: the hold moves to executing with a new execution, under one compare-and-set
    // with the reservation and the decision's own parts.
    const timeoutMs = rule?.handlerTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
    const execution: StoredExecution = {
      id: executionId,
      attempt: record.executions.length + 1,
      startedAt: now,
      reservedAt: now,
      deadline: now + timeoutMs + RUN_DEADLINE_MARGIN_MS,
      outcome: 'running',
      opKey: operationKeyOf(ring, principal, executionId),
    };
    const next: CallHoldRecord = {
      ...record,
      status: 'executing',
      ...(input.decided === undefined ? {} : { decided: input.decided }),
      executions: [...record.executions, execution],
    };
    const run: RunContext = Object.freeze({
      holdId,
      executionId,
      attempt: execution.attempt,
      idempotencyKey: stored.idempotencyKey,
      decisionId: input.decisionId,
    });
    const outcome = await quotas.reserveRun(staged, read.snapshot, {
      parts: {
        expect: { ...input.parts.expect, [hold.key]: hold.version },
        put: { ...input.parts.put, [hold.key]: next },
        evidence: input.parts.evidence,
        events: [
          ...input.parts.events,
          buildHoldEvent({
            eventId: `evt_${randomBytes(16).toString('base64url')}`,
            type: 'hold.decided',
            holdId,
            kind: 'call',
            status: 'executing',
            approverRole: record.approverRole,
            at: now,
          }),
        ],
      },
      notAfter: input.notAfter ?? record.expiresAt,
      holdId,
      approval: input.approval,
      contentHash: record.contentHash,
      landedLate: () => settle(staged, run, execution, rule?.sideEffects ?? 'once', { kind: 'started_late' }),
    });
    if (typeof outcome !== 'object' || outcome.kind === 'retry') return { kind: 'retry' };
    if (outcome.kind === 'refused') {
      // Past an expiry at the lock: check again from check 1, which names it.
      if (outcome.rule === 'plan.expired_at_commit') return { kind: 'retry' };
      if (outcome.rule === 'record_too_large') return { kind: 'refuse', reason: 'record_too_large', rule: 'record_too_large' };
      // The journal couldn't take the reservation (a D9 cause, a newer generation, a durable wait that timed out, a failed
      // journal; draft 2.7's table): nothing runs and nothing is thrown. A start batch that lands late is settled as never
      // sent (`landedLate`); if this copy dies first, the sweep marks the execution `uncertain` at its deadline.
      if (JOURNAL_RULES.has(outcome.rule)) return { kind: 'refuse', reason: 'journal_unavailable', rule: outcome.rule };
      throw new Error('MCPack: the approval could not be recorded: the state store refused it.');
    }
    return {
      kind: 'go',
      staged,
      execution,
      run,
    };
  };

  /**
   * Settle one execution and its operation in one durable batch, by the tool's `sideEffects`. `started_late`: its start
   * batch landed after the decision was refused, so it was never dispatched.
   *
   * An answer of the tool that the batch stores for collection is checked first, once, and joins the person's session in
   * that batch (21C contracts §1.4, §2.4). Whether it is stored is read with the hold, so an answer nobody can collect (an
   * uncertain run's, an earlier run's, one that came after an operator's settlement) is neither checked nor joined.
   */
  const settle = async (
    call: StagedCall,
    run: RunContext,
    execution: StoredExecution,
    sideEffects: NormalisedToolRule['sideEffects'],
    settlement: Settlement | { readonly kind: 'started_late' },
  ): Promise<CallToolResult | undefined> => {
    const now = opts.now();
    const none = sideEffects === 'none';
    let outcome: 'completed' | 'failed' | 'uncertain';
    let errorClass: KnownExecutionErrorClass | undefined;
    let result: CallToolResult | undefined;
    let usage: UsageChange = 'keep';
    // A failure MCPack made itself (isNoAnswer: the connection lost mid-call) is no answer from the tool, never its
    // error: a lost reply (20-FIX-3).
    const answered = (settlement.kind === 'result' || settlement.kind === 'late') && !isNoAnswer(settlement.result);
    const reason = settlement.kind === 'result' ? isNotSent(settlement.result) : undefined;
    const startedLate = settlement.kind === 'started_late';
    const notRun = (words: string): string =>
      `Not run: ${words}. Nothing was sent, and its usage was given back. This approval is used up: call the tool again to ask for a new one.`;
    const unsent = startedLate
      ? notRun(STARTED_LATE_WORDS)
      : reason === undefined
        ? undefined
        : reason === 'stopped'
          ? STOPPED_RUN_TEXT
          : notRun(NOT_SENT_WORDS[reason]);
    const httpStatus = settlement.kind === 'result' ? httpStatusOf(settlement.result) : undefined;
    if (answered) {
      result = settlement.result;
      if (result.isError !== true) outcome = 'completed';
      else if (none) {
        outcome = 'failed';
        usage = 'release';
      } else {
        outcome = 'uncertain';
        errorClass = 'tool_error';
      }
    } else if (unsent !== undefined) {
      // Never sent (21B draft 3.4): this execution can't have run, whatever the tool's side effects. The text is stored
      // only for a hold with no other run, in the batch that gives the usage back.
      outcome = 'failed';
      usage = 'release';
      result = { content: [{ type: 'text', text: `${unsent} (decision ${run.decisionId})` }], isError: true };
    } else if (none) {
      // A read that never answered changed nothing: failed, released, never a dead letter (GN-4).
      outcome = 'failed';
      usage = 'release';
      result = { content: [{ type: 'text', text: `${RUN_FAILED_TEXT} (decision ${run.decisionId})` }], isError: true };
    } else {
      outcome = 'uncertain';
      errorClass = settlement.kind === 'timeout' ? 'handler_timeout' : 'lost_reply';
    }
    const late = settlement.kind === 'late';
    const opStatus: OperationRecord['status'] = outcome;
    // The tool's own answer: not a failure MCPack made, nor its text in place of one that repeated its credential.
    const answer = answered && result !== undefined && !isWithheld(result) ? result : undefined;
    let unchecked = answer !== undefined && opts.checkAnswer !== undefined;
    let found: Extract<Settlement, { readonly kind: 'result' }>['found'];
    let asked = false;
    // The operation lives as long as its hold (its `keepUntil` stays null, 18-12). What it becomes doesn't depend
    // on `late` (contracts draft §4.3): an on-time result meets an operator's settlement as a late one does.
    const settleNow = () => quotas.settleOperation({
      opKey: execution.opKey,
      now,
      throughTimeouts: true,
      ...(answer === undefined ? {} : { session: { call, found } }),
      change: (op) => {
        // The run's own settlement. A tool error after uncertain (§4.3 (a)) leaves it uncertain, its usage kept; the
        // hold store adds one record and no event (at most one hold.uncertain event per execution).
        if (op.status === 'reserved' || op.status === 'running' || op.status === 'uncertain') return { ...op, status: opStatus };
        // A `sideEffects: 'none'` run that failed: a late answer changes nothing (GN-4).
        if (op.status === 'failed') return undefined;
        // An operator settled it first (§4.3 (b); 18-12). A success after "not done" is charged again
        // (RD-13); anything else leaves the operation as settled and goes to evidence only.
        return op.status === 'released' && outcome === 'completed' ? { ...op, status: 'completed' } : op;
      },
      // After an operator's settlement (the operation `released` or `completed`): a contradicted success charges
      // again, and every other result keeps what the operator decided, a failed result after "done" included.
      usage: (before) =>
        before.status === 'released' || before.status === 'completed'
          ? before.status === 'released' && outcome === 'completed'
            ? 'charge'
            : 'keep'
          : usage,
      extra: () => {
        const parts = holds.executionParts({
          holdId: run.holdId,
          executionId: run.executionId,
          outcome,
          ...(errorClass === undefined ? {} : { errorClass }),
          ...(result === undefined ? {} : { result }),
          decisionId: run.decisionId,
          late,
          ...(answered ? {} : { noAnswer: true }),
          ...(unsent === undefined ? {} : { notSent: true as const }),
          ...(startedLate ? { startedLate: true as const } : {}),
          ...(httpStatus === undefined ? {} : { httpStatus }),
          ...(unchecked ? { unchecked } : {}),
          ...(found === undefined ? {} : { found: { rules: found.rules, scores: highestScores(found.scores) } }),
          now,
        });
        if (!unchecked) return parts;
        return parts.then((made) => ((asked = made?.unchecked === true) ? undefined : made));
      },
    });
    let landed = await settleNow();
    if (asked) {
      // The hook runs outside every turn and batch, then the settlement is made with what it found.
      let settled!: () => void;
      const checked = await opts.checkAnswer!(call, answer!, new Promise<void>((resolve) => (settled = resolve)));
      if (checked?.kind === 'result') ({ result, found } = checked);
      unchecked = false;
      landed = await settleNow().finally(settled);
    }
    return landed === true ? result : undefined;
  };

  /**
   * Dispatch outside the turn, under the handler timeout; settle whatever
   * comes. One execution's settlements run one at a time, in order, so a
   * late result never reads the records before the timeout's own write.
   */
  const dispatch = (staged: StagedCall, run: RunContext, execution: StoredExecution): void => {
    const rule = ruleOf(staged.tool);
    const sideEffects = rule?.sideEffects ?? 'once';
    let order: Promise<unknown> = Promise.resolve();
    const reserved: Reserved = {
      kind: 'reserved',
      timeoutMs: rule?.handlerTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS,
      settle: (settlement) => {
        // settle never rejects (settleOperation catches), so the chain never breaks.
        const done = order.then(() => settle(staged, run, execution, sideEffects, settlement));
        order = done;
        const tracked = done.finally(() => running.delete(tracked));
        running.add(tracked);
        return done;
      },
    };
    // The run has no caller: its own signal, aborted only by the handler timeout. Its answer, a late one included, is
    // tracked from dispatch (20-RV-2).
    const started = dispatchReserved((call, signal) => opts.dispatch(call, run, signal), staged, new AbortController().signal, reserved, opts.track);
    const tracked = started.then(ignore, ignore);
    running.add(tracked);
    void tracked.finally(() => running.delete(tracked));
  };

  return {
    async attempt(input) {
      const { holdId, hold } = input;
      // Check 2: the stored request.
      const opened = await openStoredRequest(holds, holdId, hold);
      // A dead letter whose retention just ended: the action reads it again and answers `request_deleted`.
      if (opened.kind === 'deleted') return { kind: 'retry' };
      if (opened.kind === 'key_unavailable') return { kind: 'refuse', reason: 'request_key_unavailable', rule: 'approval.request_key_unavailable' };
      if (opened.kind === 'unreadable') return { kind: 'final', refusal: 'request_unreadable', rule: 'hold.request_unreadable' };
      const { stored } = opened;
      const { record } = hold;

      // Check 3: the caller-status hook, outside the turn and any write.
      const status = await input.status.ask(stored.principal, { tool: record.tool, role: stored.role ?? undefined });
      if (status === 'unavailable') return { kind: 'refuse', reason: 'caller_check_unavailable', rule: 'caller.check_unavailable' };
      if (status === 'inactive') return { kind: 'final', refusal: 'caller_inactive', rule: 'caller.inactive' };

      // The second lock behind the startup pass (21B draft §5.5): the approval was for another tool server or credential, the
      // call's own or one that its plan names.
      if ((opts.binding?.().compare(record, await planOf(record, stored)) ?? 'same') !== 'same') {
        return { kind: 'final', refusal: 'upstream_changed', rule: 'hold.upstream_changed' };
      }

      // Check 4's policy, and check 5's visibility under the current role mapping.
      if (underAnotherRulebook(record, policyHash)) return { kind: 'final', refusal: 'policy_changed', rule: 'plan.policy_changed' };
      // `'*'` allows any name, so a tool this gate no longer serves is checked for itself.
      if (!opts.toolNames.has(record.tool) || !opts.isVisible(record.tool, opts.roleOf(stored.principal))) {
        return { kind: 'final', refusal: 'tool_not_available', rule: 'role.not_visible' };
      }

      // With sessions, a person's busy agents can make a start lose: past the first few it waits a moment, outside the turn.
      if (quotas.hooks.session !== undefined) await beforeTry(input.lost ?? 0);

      // Checks 4 to 7 and the start batch, in the caller's turn, at the head of the line (D-18-46).
      const person = stored.principal.userKey;
      const turn = queue.enter(person, { front: true });
      if (turn !== true) await turn;
      let verdict: Awaited<ReturnType<typeof checkAndStart>>;
      try {
        verdict = await checkAndStart(input, stored);
      } finally {
        queue.leave(person);
      }
      if (verdict.kind !== 'go') return verdict;
      dispatch(verdict.staged, verdict.run, verdict.execution);
      return { kind: 'started', executionId: verdict.execution.id };
    },
    async idle() {
      while (running.size > 0) await Promise.all([...running]);
    },
  };
}
