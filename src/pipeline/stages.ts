/**
 * The decision pipeline (ADR-003 §1; D-18-15). Every `tools/call`, direct or
 * through `call_tool`, passes these stages in order; the first stage that
 * refuses decides the answer and no later stage runs:
 *
 * 1. raw request scan and identity: done at ingress and by the gate before
 *    {@link runPipeline} is called;
 * 2. role: the tool is visible to the caller's role → else `Unknown tool`;
 * 3. `hold_id` present: the check-back branch (hook; 18-10's `createCheckBack`
 *    in `src/holds/check-back.ts`); nothing below runs, nothing is reserved;
 * 4. static hard rules (`forbiddenFor`) → the generic refusal;
 * 5. arguments: `parseStrict` against the tool's schema, after the reserved
 *    arguments are stripped, and the measure argument present (D-18-34) and
 *    a non-negative safe integer (D-18-39), the target sent in its canonical
 *    spelling (D-18-38; with `onVariant: 'forward'` the canonical value
 *    replaces it), and the target's pure checks (shape, at most 256 `each`
 *    elements, pattern; R1-A-5) → the generic refusal;
 * 6. plan checks through {@link PlanLookup} for a tool that needs a plan →
 *    `PLAN_REQUIRED` without a handle, else one of the five fixed hints;
 *    only then is usage read (keyed windows and rolling caps; R1-A-5). While
 *    the gate clock's alarm is active (D-18-51), such a call is refused with
 *    `CLOCK_UNAVAILABLE` first, before a reconcile or any plan read;
 * 7. argument-dependent hard rules (`denyIf`, through the rule-only engine),
 *    then the configured `RiskEngine`, each through `runEngine` → the generic
 *    refusal for `deny`; stage 8 for `hold`;
 * 8. hold admission (hook; 18-10's `createHoldAdmission` in
 *    `src/holds/admit.ts`, answering `HeldResult`; without the hook: the
 *    generic refusal, so a hold fails closed);
 * 9. reservation (hook, 18-09; default: nothing to reserve), with the call's
 *    `authorized` evidence record, durable before dispatch even when there is
 *    nothing to reserve (board Q2 (a); 19-05), then dispatch of the canonical
 *    arguments only. A deployment without evidence (D-19-04) dispatches a call
 *    with nothing to reserve straight away, as Phase 18 did.
 *
 * Every refusal is answered after its `denied` record is committed: the gate
 * writes it from the outcome (`call` carries the staged call once the
 * arguments parsed), stage 8's hook writes its own (19-05).
 *
 * **D9** (19-09): a call that got past stage 7 asks
 * {@link PipelineHooks.journal} once before stage 8 or stage 9. While the
 * journal can't take a decision (the evidence buffer at its limit, the disk
 * nearly full, the journal failed), the call gets the generic refusal at the
 * stage it reached, and nothing is held, reserved or dispatched (in every
 * mode, S2).
 *
 * In one process, one person's calls of tools with a rulebook entry take
 * turns from stage 6 through stage 9's reservation commit (D-18-46; see
 * {@link ReservationQueue}); the turn ends before stage 8 and before dispatch.
 *
 * Deterministic: the same principal, arguments, policy hash, engine version,
 * plan and quota state and clock give the same outcome and rules fired. The
 * decision ID is random per call and is never an input to any stage.
 *
 * @since v2.0 (Phase 18)
 */
import { createHash } from 'node:crypto';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { isNoAnswer } from '../backend.js';
import { canonicalise, parseStrict, RESERVED_ARGUMENTS, stripReserved } from '../canonical.js';
import type { StrictReason, StrictResult, StrictSchema } from '../canonical.js';
import type { GateMode, Principal, RuleHit, WouldBeStage } from '../contracts.js';
import { PERSISTED_LIMITS } from '../contracts.js';
import type { Digest, KeyedDigest } from '../crypto/digest.js';
import type { EngineRun } from '../holds/hold-store.js';
import type { LoadedKeyRing } from '../keys/provider.js';
import { createRuleEngine, engineHitsOf } from '../engine/rule-engine.js';
import { runEngine, runRuleEngine } from '../engine/risk-engine.js';
import type { CallContext, Decision, PlanView, RiskEngine, RunEngineOptions } from '../engine/risk-engine.js';
import { classify } from '../meta/classify.js';
import type { MetaClassification, MetaRuleView } from '../meta/classify.js';
import type { ProgressRelay } from '../meta/relay.js';
import { forwardTarget, MISSING, readMeasure, resolvePointer, targetOfCall } from '../rulebook/target.js';
import type { NormalisedRulebook, NormalisedToolRule } from '../rulebook/types.js';
import { sessionView } from '../session/record.js';
import type { SessionChange } from '../session/record.js';
import type { SessionRead } from '../session/store.js';
import { clockUnavailable, genericRefusal, planHint, planRequired } from './refusals.js';
import type { PlanHint } from './refusals.js';
import { rollingCapsFor } from './rolling.js';

// ─── Plans (18-08 implements) ───────────────────────────────────────────────────

/**
 * What stage 6 asks the plan store. `handle` is the caller's `plan_handle`
 * as sent. Another principal's handle and an unknown handle must take one
 * code path and give the same answer (PH-2).
 *
 * @since v2.0 (Phase 18)
 */
export interface PlanQuery {
  readonly handle: string;
  readonly principal: Principal;
  readonly role: string | undefined;
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly measure: number;
  readonly policyHash: Digest;
  readonly now: number;
  /** The call's memo (P1-3): the handle's keyed digest is computed once per call. Internal. */
  readonly memo?: CallMemo | undefined;
  /** A watch copy's check (21A-17b): the plan's stored usage is taken as zero, so this call alone can trip its limits. Internal. */
  readonly alone?: true | undefined;
}

/**
 * Plan checks 1 to 6 of ADR-003 §1: a usable plan, or one fixed hint and the
 * rule behind it (evidence only, never the wire). A failed check with
 * `generic: true` is answered with the generic refusal instead of its hint:
 * the plan store sets it when the exceeded limit came from a secret cap,
 * not from the agent's request, so no answer depends on a cap (D-18-41).
 *
 * @since v2.0 (Phase 18)
 */
export type PlanCheck =
  | { readonly ok: true; readonly plan: PlanView }
  | { readonly ok: false; readonly hint: PlanHint; readonly rule: string; readonly generic?: true };

/** @since v2.0 (Phase 18) */
export interface PlanLookup {
  check(query: PlanQuery): PlanCheck | Promise<PlanCheck>;
}

/**
 * The plan lookup until 18-08: there are no plans, so every handle is "not
 * valid for this caller".
 *
 * @since v2.0 (Phase 18)
 */
export const NO_PLANS: PlanLookup = Object.freeze({
  check: (): PlanCheck => ({ ok: false, hint: 'invalid', rule: 'plan.unknown' }),
});

// ─── Hooks for stages 3, 8 and 9 ────────────────────────────────────────────────

/**
 * This person's usage that the engine and an approver see (ADR-003 §3a; G3,
 * G8): one entry per canonical target (per element of an `each` target), or
 * the (person, tool) window for a tool without a target.
 *
 * @since v2.0 (Phase 18)
 */
export interface UsageView {
  readonly target?: readonly { readonly hash: KeyedDigest; readonly usedInWindow: number }[];
  readonly usedInWindow?: number;
}

/**
 * One call's memo (P1-3, P1-7): a value that depends only on the call and
 * the content key ring, such as a keyed digest, the operation key or the
 * `authorized` evidence record, is made once, on first use, and reused by
 * every later stage and every attempt of stages 6 to 9. A value is kept under
 * the ring it was made with: a call with a session uses two, the content and
 * the principal ring, in turn. The pipeline makes a fresh memo for each call,
 * so nothing in it, plan handle digests included, outlives the call.
 *
 * @since v2.0 (Phase 18)
 */
export class CallMemo {
  readonly #rings = new Map<LoadedKeyRing, Map<string, unknown>>();

  /** The value named `name` under `ring`: `make()` on its first use, the same value after. */
  once<T>(ring: LoadedKeyRing, name: string, make: () => T): T {
    let values = this.#rings.get(ring);
    if (values === undefined) this.#rings.set(ring, (values = new Map()));
    if (values.has(name)) return values.get(name) as T;
    const value = make();
    values.set(name, value);
    return value;
  }
}

/**
 * `memo.once(...)`, or `make()` when the caller has no memo (a hook called
 * outside the pipeline).
 *
 * @since v2.0 (Phase 18)
 */
export function onceFor<T>(memo: CallMemo | undefined, ring: LoadedKeyRing, name: string, make: () => T): T {
  return memo === undefined ? make() : memo.once(ring, name, make);
}

/**
 * The call as it reaches a hook: arguments strictly parsed, reserved names
 * stripped, in canonical form.
 *
 * @since v2.0 (Phase 18)
 */
export interface StagedCall {
  readonly decisionId: string;
  readonly principal: Principal;
  readonly role: string | undefined;
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly canonicalArgs: string;
  readonly measure: number;
  readonly plan: PlanView | undefined;
  readonly now: number;
  /** The caller's `plan_handle` when stage 6 accepted it; internal, never echoed. */
  readonly planHandle?: string | undefined;
  /** The operation ID: the one MCPack's own code set for the call (never anything the caller sent), else the decision ID. */
  readonly operationId: string;
  /** The usage stage 7 saw, when quotas are configured (hold facts, 18-10). */
  readonly usage?: UsageView | undefined;
  /** This call's memo (P1-3): the same one for every stage and attempt. Internal. */
  readonly memo?: CallMemo | undefined;
  /**
   * P1-5: `args` is the one copy of the arguments as sent (keys in the order
   * sent, not frozen, held by nothing else), and dispatch hands it to the tool
   * as is. Set only on a call of a tool without a rulebook entry that no
   * engine reads and no operation records, which goes straight to stage 9's
   * commit of its `authorized` record (19-05), then dispatch;
   * on every other call `args` is the frozen canonical copy and dispatch
   * gives the tool a fresh parse of `canonicalArgs`. Internal.
   */
  readonly argsAsSent?: true | undefined;
  /**
   * A run of a hold (18-11): the operation keys of the hold's own earlier
   * executions. The usage read leaves their charges out of the cumulative
   * windows the rules re-check, so a re-dispatch is never held again for
   * what the hold itself already used (FU-11); rolling caps still count them.
   * Internal.
   */
  readonly ownOperations?: readonly string[] | undefined;
  /**
   * Stage 7's scores (contracts draft 5.2): the engines' merged by maximum per
   * name, the first 16 names in sorted order; absent when none. Written on the
   * call's `authorized` and `held` records, and on a `denied` record refused at
   * stage 7 only. Never set on a run of a hold. Internal.
   */
  readonly scores?: Readonly<Record<string, number>> | undefined;
  /**
   * A watch call (21A-17a; contracts draft 2.1, 2.2, 2.4): what is forwarded and what enforce would have done.
   * Present on every call a watch copy forwards; it makes the call take the unreserved path and its `authorized`
   * record a fitted watch record. Internal.
   */
  readonly watch?: WatchCall | undefined;
  /**
   * The caller's `_meta` as the gate judged it (21A-21b; contracts draft 3.1, 3.2); absent when the request had none.
   * No stage reads it: no `_meta` key changes a decision, and it is in neither hash, the hold's dedupe key nor the
   * reconcile. Dispatch forwards `meta.forwarded`; a hold seals none of it, and a run of a hold has none (draft 3.6).
   * Internal.
   */
  readonly meta?: CallerMeta | undefined;
  /**
   * The person's session as stage 7 saw it (21C contracts §2.4), for stage 9's join; absent when sessions aren't in use,
   * and on a call no engine read. Internal.
   */
  readonly session?: SessionRead | undefined;
  /**
   * The frozen context stage 7 gave the engines, for the response hook (21C contracts §1.4). Set only when answers are
   * checked; absent on a watch call that enforce would have stopped before stage 7. Internal.
   */
  readonly context?: CallContext | undefined;
}

/**
 * The caller's `_meta` for one call, as the gate judged it (21A-21b; contracts draft 3.1, 3.2): once, where the tool
 * resolved (for `call_tool`, the inner tool), in the gate's mode, by that tool's `meta` rule. Internal.
 *
 * @since v2.0 (Phase 21)
 */
export interface CallerMeta extends MetaClassification {
  /** Every key the gate saw (after the SDK lifted its envelope keys), past the 32 judged included (draft 3.1). */
  readonly keys: number;
  /**
   * The call's progress relay (21A-22; draft 3.4), when its token got a slot. Only a live call's dispatch reads it; a
   * refusal's or a hold's meta ({@link forwardingNothing}) has none, and the gate closes it when the call settles.
   */
  readonly relay?: ProgressRelay | undefined;
}

/**
 * Judges a request's `_meta` for one call (contracts draft 3.1, 3.2): undefined when it had none, an empty one, or
 * one that isn't a plain object (which is none). A `relay` is the call's progress relay, its slot already taken: its
 * token is relayed and not counted as dropped; without one a token is counted as dropped (draft 3.2 rule 5). The call
 * keeps the relay only when the classification counted its token as relayed (21A-fix16): a token rule 1 or rule 2a
 * drops is counted and relays nothing, and its slot is released here.
 *
 * @since v2.0 (Phase 21)
 */
export function judgeCallerMeta(
  received: unknown,
  rule: MetaRuleView | undefined,
  mode: GateMode,
  relay?: ProgressRelay,
): CallerMeta | undefined {
  const judged = classify(received, rule, mode, relay !== undefined);
  if (relay !== undefined && !judged.relayed) relay.close();
  // `classify` answers none for anything but a plain object; an empty one is none too.
  if (judged.received.length === 0 && judged.dropped === 0) return undefined;
  return Object.freeze({
    forwarded: Object.freeze(judged.forwarded),
    received: Object.freeze(judged.received),
    dropped: judged.dropped,
    wouldDrop: Object.freeze(judged.wouldDrop),
    ...(judged.enforced === undefined
      ? {}
      : { enforced: Object.freeze({ forwarded: Object.freeze(judged.enforced.forwarded), dropped: judged.enforced.dropped }) }),
    keys: Object.keys(received as object).length,
    ...(relay === undefined || !judged.relayed ? {} : { relay }),
  });
}

const NOTHING_FORWARDED: Readonly<Record<string, unknown>> = Object.freeze(Object.create(null) as Record<string, unknown>);
const NO_NAMES: readonly string[] = Object.freeze([]);

/**
 * The caller's `_meta` on a decision that forwards nothing, a hold or a refusal (contracts draft 3.5, 3.6): every key
 * the gate saw is dropped and counted, and nothing would have been dropped in watch's place.
 *
 * @since v2.0 (Phase 21)
 */
export function forwardingNothing(meta: CallerMeta): CallerMeta {
  return Object.freeze({ forwarded: NOTHING_FORWARDED, received: meta.received, dropped: meta.keys, wouldDrop: NO_NAMES, keys: meta.keys });
}

/**
 * The caller's `_meta` as enforce mode would have judged it (21A-23; contracts draft 5.3, "Watch's `'record'`
 * prediction"): in watch, enforce's forwarded keys and count and no `wouldDrop`; in enforce, the judgement itself.
 *
 * @since v2.0 (Phase 21)
 */
export function enforceView(meta: CallerMeta): CallerMeta {
  if (meta.enforced === undefined) return meta;
  return Object.freeze({ forwarded: meta.enforced.forwarded, received: meta.received, dropped: meta.enforced.dropped, wouldDrop: NO_NAMES, keys: meta.keys });
}

/** The call as a decision that forwards nothing sees it (a hold, a refusal): every received `_meta` key dropped. */
function nothingForwarded(call: StagedCall): StagedCall {
  return call.meta === undefined ? call : Object.freeze({ ...call, meta: forwardingNothing(call.meta) });
}

/**
 * What a watch copy forwards and records for a call (21A-17a; contracts draft 2.1 to 2.4). Internal.
 *
 * @since v2.0 (Phase 21)
 */
export interface WatchCall {
  /**
   * The arguments as sent: the copy the always-on checks made, reserved arguments removed, keys in the order sent.
   * Undefined when the request omitted `arguments`: a wrap or proxy backend then sends none (a build handler gets `{}`).
   */
  readonly forward: Record<string, unknown> | undefined;
  /** What enforce would have refused or held, at the first stage that would have; absent when it would have allowed. */
  readonly wouldBe?: { readonly outcome: 'deny' | 'hold'; readonly stage: WouldBeStage } | undefined;
  /** What enforce would have recorded as `rulesFired`: the deciding stage's rules, deciding rule first; none when it would have allowed. */
  readonly rulesFired: readonly string[];
  /** An engine's own cap dropped hits, so `rulesFired` is not all of them (`cut`). */
  readonly rulesCapped?: true | undefined;
  /** The cumulative checks (contracts draft 2.5) this call evaluated alone: sorted; absent when none applied. */
  readonly cumulativeSkipped?: readonly string[] | undefined;
}

/**
 * What the usage hook read before stage 6: the view for stage 7, an opaque
 * snapshot the reservation commits against, and whether the rolling caps
 * have room. `ok: false` is a target refused at stage 5 (ADR-003 §3a).
 *
 * @since v2.0 (Phase 18)
 */
export type UsageRead =
  | { readonly ok: true; readonly view: UsageView; readonly snapshot: unknown; readonly capsHaveRoom: boolean }
  | { readonly ok: false; readonly rule: string };

/**
 * How a dispatch ended, for the reservation to record: the tool's result, no
 * answer within the handler timeout, a thrown error, or a result that came
 * after the timeout.
 *
 * @since v2.0 (Phase 18)
 */
export type Settlement =
  | {
      readonly kind: 'result';
      readonly result: CallToolResult;
      /**
       * What the response hook found, or why it didn't check the answer (21C contracts §1.3): it joins the person's
       * session. `rules`, with the scores, go on the call's `completed` record, after the settlement's own (§5.1).
       */
      readonly found?: Pick<SessionChange, 'scores' | 'unscreened'> & { readonly rules?: readonly string[] };
    }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'error'; readonly error: unknown }
  | { readonly kind: 'late'; readonly result: CallToolResult };

/**
 * A reservation that was committed: dispatch within `timeoutMs`, then
 * `settle`. `settle` returns the caller's answer (nothing for `late`).
 *
 * @since v2.0 (Phase 18)
 */
export interface Reserved {
  readonly kind: 'reserved';
  /** Undefined: no handler timeout (a tool without a rulebook entry; the caller's timeout governs). */
  readonly timeoutMs: number | undefined;
  settle(settlement: Settlement): Promise<CallToolResult | undefined>;
  /**
   * D-19-09: the reservation is queued, not yet on disk. Stage 9 ends the
   * person's turn, then waits for this outside it, and dispatches only on
   * `ok`. `retry`: a batch it read failed at the flush, so stages 6 to 9 run
   * again; `refused`: the generic refusal with that rule (the plan expired at
   * append, the durable wait timed out, the journal failed). Absent: the
   * reservation was durable when stage 9 got it.
   */
  readonly durable?: Promise<DurableOutcome>;
}

/**
 * How a queued reservation ended (D-19-09).
 *
 * @since v2.0 (Phase 19)
 */
export type DurableOutcome = { readonly kind: 'ok' } | { readonly kind: 'retry' } | { readonly kind: 'refused'; readonly rule: string };

/**
 * Stage 9's answer: `true` (nothing to reserve) or `false` (the generic
 * refusal), a refusal with its rule, `retry` (the batch conflicted: run
 * stages 6 to 9 again on fresh state), a recorded outcome (an operation-ID
 * retry), or a committed reservation.
 *
 * @since v2.0 (Phase 18)
 */
export type ReserveOutcome =
  | boolean
  | { readonly kind: 'refused'; readonly rule: string }
  | { readonly kind: 'retry' }
  | { readonly kind: 'recorded'; readonly result: CallToolResult }
  | Reserved;

/**
 * Stage hooks that later plans fill: the check-back (18-10), hold admission
 * (18-10) and the reservation (18-09). Each default fails closed or does
 * nothing, as stated.
 *
 * @since v2.0 (Phase 18)
 */
export interface PipelineHooks {
  /**
   * Stage 3 (18-10: `createCheckBack`). `canonicalArgs` is the canonical form
   * of the other arguments sent with `hold_id` (reserved names stripped, the
   * always-on checks only, never `required`): undefined when none were sent,
   * null when they don't parse. Default without the hook: the generic refusal.
   */
  checkBack?(input: {
    readonly decisionId: string;
    readonly principal: Principal;
    readonly role: string | undefined;
    readonly tool: string;
    readonly holdId: unknown;
    readonly canonicalArgs?: string | null | undefined;
  }): CallToolResult | Promise<CallToolResult>;
  /**
   * Stage 8 (18-10: `createHoldAdmission`, which answers `HeldResult`).
   * Default without the hook: the generic refusal, so a hold fails closed.
   */
  admitHold?(call: StagedCall, decision: Decision, runs?: readonly EngineRun[]): CallToolResult | Promise<CallToolResult>;
  /**
   * Direct-call reconcile (ADR-003 §5.9), after stage 5, only for a request
   * carrying an operation ID: the recorded outcome, a claim to complete an
   * uncertain one, a refusal, or undefined for an operation not seen before.
   */
  reconcile?(call: StagedCall): Promise<Exclude<ReserveOutcome, boolean | { readonly kind: 'retry' }> | undefined>;
  /** Usage and targets for stages 5 to 7 (18-09). Default: none. */
  usage?(call: StagedCall): Promise<UsageRead>;
  /**
   * A watch copy's usage (21A-17b; contracts draft 2.5): the keyed target hashes and the caps' room judged on this call
   * alone, every stored usage taken as zero; nothing is read from a usage window, rolling cap or operation record.
   * Default: none.
   */
  usageAlone?(call: StagedCall): Promise<UsageRead>;
  /**
   * The person's session before stage 7, in both modes (21C contracts §2.4): what the engines see, and what stage 9
   * joins the tool to. A journal that can't give one refuses the call, in watch mode too. Default: sessions aren't in use.
   */
  session?(call: StagedCall): Promise<{ readonly ok: true; readonly read: SessionRead } | { readonly ok: false; readonly rule: string }>;
  /** Stage 9. Default: nothing to reserve. */
  reserve?(call: StagedCall, snapshot?: unknown): ReserveOutcome | Promise<ReserveOutcome>;
  /**
   * D9 (19-09; 19-FORMAT-DRAFT §11.2; `src/evidence/buffer.ts`): whether the
   * journal can take a decision that lets this call run or holds it. Asked
   * once, by a call that got past stage 7, before stage 8's admission or
   * stage 9's reservation; a call refused earlier is never asked (its
   * refusal record uses the journal's reserve). Undefined: go on. Otherwise
   * `rule` names the cause: the generic refusal under `rule`; nothing is
   * reserved, held or dispatched (in every mode).
   *
   * Default: never (no journal).
   */
  journal?(): { readonly rule: string } | undefined;
  /**
   * A watch copy's stage 8 (21A-17b; contracts draft 2.1 row 8): the first of stage 8's checks that need no stored state
   * to refuse a call enforce would hold, as its rule and the rules recorded beside it; undefined when none refuses.
   * Nothing is sealed, stored or counted. Default: none.
   */
  predictHold?(call: StagedCall, decision: Decision, runs?: readonly EngineRun[]): { readonly rule: string; readonly also: readonly string[] } | undefined;
  /**
   * A watch copy's `'record'` prediction (21A-17b; contracts draft 5.3): whether the `authorized` record enforce would
   * write for this call, built from enforce's own fields and fitted by steps 1 to 5, fits the record limit.
   * Default: it fits.
   */
  predictRecord?(call: StagedCall): boolean;
  /**
   * A watch copy's stage 9 (21A-17a): the unreserved path for any tool. Its `authorized` record is durable before the
   * call runs, and a `completed` record follows; nothing is reserved. Default: nothing to record, dispatch only.
   */
  authorize?(call: StagedCall): ReserveOutcome | Promise<ReserveOutcome>;
}

// ─── The per-person reservation queue (D-18-46) ─────────────────────────────────

/**
 * Most calls of one person that may wait for a turn through stages 6 to 9,
 * besides the call whose turn it is (D-18-46). Far above any one person's
 * legitimate concurrency (the latency workload runs 32 at once); a call past
 * it gets the generic refusal, evidence rule `quota.queue_full`.
 *
 * @since v2.0 (Phase 18)
 */
export const MAX_QUEUED_PER_PERSON = 256;

/**
 * Turns through stages 6 to 9 (D-18-46). In one process, one person's
 * plan-gated and quota calls (a tool that needs a plan, keeps a cumulative
 * window for its approval threshold, or has a rolling cap for the caller's
 * role) run the plan check, the usage read, the engines and the reservation
 * commit one at a time, in arrival order, so they never lose a
 * compare-and-set to each other: without turns, a retry loop with no
 * fairness let some callers lose every attempt (`quota.contention`). A turn
 * ends before hold admission and before dispatch, so a tool's run, a timeout
 * or a hold never holds it, and a refusal or a thrown error ends it too.
 * Other calls (a tool without a rulebook entry, or one with nothing shared to
 * reserve against) never take a turn; different people never wait on each
 * other. Compare-and-set stays for writers in other processes.
 *
 * In memory only, keyed by the person (`userKey`); an entry exists only
 * while one of the person's calls has the turn.
 *
 * @since v2.0 (Phase 18)
 */
export interface ReservationQueue {
  /**
   * Take the person's turn: `true` when it is free now, a promise that
   * resolves when it comes, or `false` when {@link MAX_QUEUED_PER_PERSON}
   * calls are already waiting. Every `true` or promise must be followed by
   * one {@link ReservationQueue.leave}.
   *
   * `front`: an approved hold's run (18-11) waits at the head of the line,
   * behind only the call whose turn it is, and is never refused for a full
   * line, so the person's own live calls can't starve a decision a person
   * made.
   */
  enter(person: string, opts?: { readonly front?: boolean }): boolean | Promise<void>;
  /** End the turn: the person's next waiting call, if any, takes it. */
  leave(person: string): void;
  /** People with a turn taken now (0 once every call has left). */
  readonly size: number;
}

/**
 * A fresh, empty queue. Each pipeline makes its own.
 *
 * @since v2.0 (Phase 18)
 */
export function createReservationQueue(): ReservationQueue {
  // Present while a call of the person has the turn; the array holds the waiting calls, oldest first.
  const people = new Map<string, (() => void)[]>();
  return {
    enter(person: string, opts?: { readonly front?: boolean }): boolean | Promise<void> {
      const waiting = people.get(person);
      if (waiting === undefined) {
        people.set(person, []);
        return true;
      }
      if (opts?.front === true) return new Promise<void>((resolve) => waiting.unshift(resolve));
      if (waiting.length >= MAX_QUEUED_PER_PERSON) return false;
      return new Promise<void>((resolve) => waiting.push(resolve));
    },
    leave(person: string): void {
      const next = people.get(person)?.shift();
      if (next === undefined) people.delete(person);
      else next();
    },
    get size(): number {
      return people.size;
    },
  };
}

// ─── Configuration and outcome ──────────────────────────────────────────────────

/**
 * Everything the pipeline is built from, once at startup.
 *
 * @since v2.0 (Phase 18)
 */
export interface PipelineConfig {
  /** Each callable tool's input schema. */
  readonly schemas: ReadonlyMap<string, StrictSchema>;
  /** Stage 2: is the tool visible to this role? */
  isVisible(tool: string, role: string | undefined): boolean;
  readonly rulebook?: NormalisedRulebook | undefined;
  readonly policyHash?: Digest | undefined;
  /** `CallContext.mode`: the gate's mode (21A-09a); default `'enforce'`. */
  readonly mode?: GateMode | undefined;
  readonly riskEngine?: RiskEngine | undefined;
  readonly plans?: PlanLookup | undefined;
  readonly hooks?: PipelineHooks | undefined;
  readonly engineOptions?: RunEngineOptions | undefined;
  /**
   * The gate clock (ADR-001 §4.4: never goes backwards; the store's `notAfter`
   * uses the same). When set, every stage takes the call's time from it, read
   * once as the call enters the pipeline, and {@link PipelineInput.now} is
   * ignored (R1-A-14).
   */
  now?(): number;
  /**
   * The gate clock's alarm (D-18-51): true while the system clock is more
   * than 5 s behind the gate's time, as of the call's {@link now}; the gate
   * counts each true answer as a refusal. A call of a tool that needs a plan
   * is then refused with `CLOCK_UNAVAILABLE` after stage 5. Default: never.
   */
  clockRefuses?(): boolean;
  /** Stage 9's dispatch, with the canonical arguments only. */
  dispatch(call: StagedCall, signal: AbortSignal): Promise<CallToolResult>;
  /**
   * Internal (20-RV-2): handed each reserved call's answer at dispatch, as
   * {@link dispatchReserved}'s `track`: the gate counts it as work in flight
   * until a late result's records are committed.
   */
  readonly track?: ((answered: Promise<void>, decided: Promise<void>) => void) | undefined;
  /** Internal (21C contracts §1.4): {@link dispatchReserved}'s `check`. Default: no answer is checked. */
  readonly checkAnswer?: AnswerCheck | undefined;
  /** Internal: the per-person turns (D-18-46). Default: a fresh queue for this pipeline; a test may pass one to watch it. */
  readonly queue?: ReservationQueue | undefined;
  /**
   * Internal (board Q1 (b), D-19-04): false for a deployment without
   * evidence. A call with nothing to reserve (P1-5) then skips stage 9's
   * hook, which would record nothing, and goes straight to dispatch, as in
   * Phase 18. Default true.
   */
  readonly recordsEvidence?: boolean | undefined;
}

/**
 * One call through the pipeline.
 *
 * @since v2.0 (Phase 18)
 */
export interface PipelineInput {
  readonly decisionId: string;
  readonly principal: Principal;
  readonly role: string | undefined;
  readonly tool: string;
  readonly args: unknown;
  /**
   * The call's time, used only when the config has no gate clock
   * ({@link PipelineConfig.now}; tests). With neither, the call throws.
   */
  readonly now?: number | undefined;
  /**
   * The operation ID MCPack's own code set for the call (the gate's internal
   * `operationId` option, 21A-21b; nothing the caller sends can set it); a
   * retry carrying it reconciles (ADR-003 §5.9).
   */
  readonly operationId?: string | undefined;
  /** The caller's `_meta` as the gate judged it (21A-21b): carried on the call as staged, read by no stage. */
  readonly meta?: CallerMeta | undefined;
  /** The request's abort signal, passed to dispatch. */
  readonly signal: AbortSignal;
}

/**
 * The stage that decided, the outcome and the rules behind it (evidence
 * only), and the answer.
 *
 * @since v2.0 (Phase 18)
 */
export interface PipelineOutcome {
  readonly stage: 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
  readonly outcome: 'allow' | 'deny' | 'hold';
  readonly rulesFired: readonly string[];
  readonly result: CallToolResult;
  /**
   * Internal (19-05): the call as staged, on a refusal that came once its
   * arguments parsed (stage 6 on), so the gate's `denied` record can carry
   * its argument hash and facts.
   */
  readonly call?: StagedCall | undefined;
  /** Internal (21A-07a): a stage 7 refusal where an engine's own cap dropped hits, so the record's `rulesFired` is not all of them (`cut`). */
  readonly rulesCapped?: true;
  /** Internal (21A-20): a watch call forwarded that enforce would have denied or held, for `metrics().decisions.wouldDeny` and `wouldHold`. */
  readonly wouldBe?: 'deny' | 'hold';
}

/**
 * The policy hash an engine sees, and every evidence record names, when there
 * is no rulebook: `sha384:` and the lowercase hex of SHA-384 over the
 * canonical JSON `null`, as `policyHash(null)` computes it (19-FORMAT-DRAFT
 * §7; D-19-05). Base64url before Phase 19.
 */
export const NO_RULEBOOK_POLICY_HASH: Digest = `sha384:${createHash('sha384').update(canonicalise(null), 'utf8').digest('hex')}`;

const unknownTool = (name: string): CallToolResult => ({
  content: [{ type: 'text', text: `Unknown tool: ${name}` }],
  isError: true,
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** `Object.prototype` or `null`: a `Date`, `Map` or class instance is not JSON arguments. */
function isPlainPrototype(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** An own data property of a plain object, else undefined. */
function ownValue(args: unknown, key: string): unknown {
  if (!isRecord(args)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(args, key);
  return descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined;
}

/** What a watch call's stages decided: enforce's outcome, the stage and the rules it would have recorded (21A-17a). */
interface WouldBeVerdict {
  readonly outcome: 'deny' | 'hold';
  readonly stage: WouldBeStage;
  readonly rules: readonly string[];
  readonly capped?: boolean;
}

/**
 * Build the pipeline. The rule-only engine is built once from the rulebook.
 *
 * @since v2.0 (Phase 18)
 */
export function createPipeline(config: PipelineConfig): (input: PipelineInput) => Promise<PipelineOutcome> {
  const { schemas, rulebook, riskEngine } = config;
  const plans = config.plans ?? NO_PLANS;
  const hooks = config.hooks ?? {};
  const policy = config.policyHash ?? NO_RULEBOOK_POLICY_HASH;
  const mode = config.mode ?? 'enforce';
  const ruleEngine = rulebook === undefined ? undefined : createRuleEngine(rulebook);
  const engines: readonly RiskEngine[] = [ruleEngine, riskEngine].filter((e): e is RiskEngine => e !== undefined);
  const engineOptions = config.engineOptions ?? {};
  const queue = config.queue ?? createReservationQueue();
  const recordsEvidence = config.recordsEvidence !== false;
  /** The call with stage 7's context, when its answer will be checked. */
  const withContext = (call: StagedCall, context: CallContext): StagedCall =>
    config.checkAnswer === undefined ? call : Object.freeze({ ...call, context });

  const ruleOf = (tool: string): NormalisedToolRule | undefined =>
    rulebook !== undefined && Object.hasOwn(rulebook.tools, tool) ? rulebook.tools[tool] : undefined;
  /** Whether a call reserves against the plan, a cumulative window or a rolling cap: what one person's calls share. */
  const sharesCounters = (rule: NormalisedToolRule, tool: string, role: string | undefined): boolean =>
    rule.needsPlan || rule.hold?.approvalThreshold !== undefined || rollingCapsFor(rulebook, tool, role).length > 0;

  return async (input: PipelineInput): Promise<PipelineOutcome> => {
    const { decisionId, principal, role, tool } = input;
    // The caller's `_meta` rides on the call as staged (21A-21b), for its dispatch and its records; no stage reads it.
    const carried = input.meta === undefined ? {} : { meta: input.meta };
    // The gate clock when configured, never the caller's wall time (R1-A-14).
    const now = config.now !== undefined ? config.now() : input.now;
    if (now === undefined) throw new TypeError('MCPack: the decision pipeline has no clock: set config.now (the gate clock).');
    const refuse = (stage: PipelineOutcome['stage'], rulesFired: readonly string[], call?: StagedCall, rulesCapped = false): PipelineOutcome => ({
      stage,
      outcome: 'deny',
      rulesFired,
      result: genericRefusal(decisionId),
      ...(call === undefined ? {} : { call: nothingForwarded(call) }),
      ...(rulesCapped ? { rulesCapped: true as const } : {}),
    });

    /** Stage 9's end: refuse, return a recorded outcome, or dispatch (under the reservation's timeout). */
    const finish = async (
      reserved: Exclude<ReserveOutcome, { readonly kind: 'retry' }>,
      staged: StagedCall,
      fired: readonly string[],
    ): Promise<PipelineOutcome> => {
      if (reserved === false) return refuse(9, ['quota.reserve_failed'], staged);
      if (reserved === true) {
        return { stage: 9, outcome: 'allow', rulesFired: fired, result: await config.dispatch(staged, input.signal) };
      }
      if (reserved.kind === 'refused') return refuse(9, [reserved.rule], staged);
      if (reserved.kind === 'recorded') {
        return { stage: 9, outcome: 'allow', rulesFired: ['quota.reconciled'], result: reserved.result };
      }
      return {
        stage: 9,
        outcome: 'allow',
        rulesFired: fired,
        result: await dispatchReserved((call, signal) => config.dispatch(call, signal), staged, input.signal, reserved, config.track, config.checkAnswer),
      };
    };

    // Stage 2: role.
    if (!config.isVisible(tool, role)) {
      return { stage: 2, outcome: 'deny', rulesFired: ['role.not_visible'], result: unknownTool(tool) };
    }

    // Stage 3: check-back. Nothing below runs.
    const holdId = ownValue(input.args, 'hold_id');
    if (holdId !== undefined) {
      const result =
        hooks.checkBack === undefined
          ? genericRefusal(decisionId)
          : await hooks.checkBack({
              decisionId, principal, role, tool, holdId, canonicalArgs: checkBackArgs(schemas.get(tool) ?? {}, input.args),
            });
      return { stage: 3, outcome: 'deny', rulesFired: ['hold.check_back'], result };
    }

    // Stage 4: static hard rules.
    const rule = ruleOf(tool);
    if (rule !== undefined && role !== undefined && rule.forbiddenFor.includes(role)) {
      return refuse(4, ['rules.forbidden']);
    }

    // Stage 5: arguments.
    const omitted = input.args === undefined;
    const raw = omitted ? {} : input.args;
    if (!isRecord(raw) || !isPlainPrototype(raw)) return refuse(5, ['args.not_object']);
    const handle = ownValue(raw, 'plan_handle');
    const schema = schemas.get(tool) ?? {};
    // P1-5: a tool without a rulebook entry that no engine reads and no operation records needs nothing but stage
    // 9's commit of its `authorized` record (board Q2 (a); 19-05) and its dispatch: one copy of the arguments as sent
    // goes to the tool, with no canonical round trip. A watch copy's calls all go on as sent (21A-17a, B-21A-24), and
    // the always-on checks refuse in both modes, before anything else is read.
    const direct = rule === undefined && engines.length === 0 && input.operationId === undefined;
    const sent = direct || mode === 'watch' ? parseSent(schema, raw, true) : undefined;
    if (sent !== undefined && !sent.ok) return refuse(5, [`args.${sent.reason}`]);

    /**
     * A watch copy's stages 5 to 9 (21A-17a; contracts draft 2.1, 2.4). The always-on argument checks refuse, as in
     * enforce, before anything else is read. Past them nothing is refused on risk: each stage enforce would refuse at
     * is evaluated in enforce's order, the first to refuse decides `wouldBe` and no later stage runs, and the call is
     * forwarded as sent (D9 aside) through the unreserved path: no reservation, no turn, no operation ID, no reconcile.
     * Quotas, stage 8's predictions and the `'record'` prediction are 21A-17b's, plans' dispositions 21A-19's.
     */
    const watched = async (): Promise<PipelineOutcome> => {
      // The copy the always-on checks made, which is what goes on (checked below, as in enforce).
      const copy = (sent as { readonly args: Record<string, unknown> }).args;
      // MCPack's operation ID is no part of watch: no key, no reconcile (draft 2.1, row 9).
      const operationId = decisionId;

      // What is decided below: the call as staged, and what enforce would have done with it.
      let staged: StagedCall;
      let would: WouldBeVerdict | undefined;
      // The cumulative checks this call evaluated on its own (draft 2.5): watch charges and reads no usage.
      const skipped = new Set<string>();
      // The one way out of the evaluation: a stage that would refuse sets `would` and leaves.
      evaluate: {
        // Nothing reads the arguments but the tool (P1-5): the copy as sent is the call.
        if (rule === undefined && engines.length === 0) {
          staged = { decisionId, principal, role, tool, args: copy, canonicalArgs: canonicalise(copy), measure: 1, plan: undefined, now, operationId, ...carried };
          break evaluate;
        }
        // Stage 5: the strict parse, the target and the measure. A failure is the verdict `'arguments'`; stages 6 and 7 are skipped.
        let failed: string | undefined;
        let measure = 1;
        let canonicalArgs = canonicalise(copy);
        let frozen: Readonly<Record<string, unknown>> | undefined;
        if (rule !== undefined) {
          const parsed = parseStrict(schema, stripReserved(raw));
          if (!parsed.ok) failed = `args.${parsed.reason}`;
          else {
            const variant = rule.target === undefined ? { ok: true as const, args: parsed.args } : forwardTarget(rule.target, parsed.args);
            if (!variant.ok) failed = 'target.variant';
            else {
              const read = readMeasure(rule, variant.args);
              if (read === undefined) failed = resolvePointer(variant.args, rule.measure!.arg) === MISSING ? 'measure.missing' : 'measure.invalid';
              else {
                measure = read;
                canonicalArgs = canonicalise(variant.args);
                frozen = Object.freeze(JSON.parse(canonicalArgs) as Record<string, unknown>);
                const found = rule.target === undefined ? undefined : targetOfCall(rule.target, frozen);
                if (found !== undefined && !found.ok) failed = `target.${found.reason}`;
              }
            }
          }
        }
        // What a failed parse records is the canonical form of the copy forwarded (draft 2.4).
        const args = frozen ?? Object.freeze(JSON.parse(canonicalArgs) as Record<string, unknown>);
        const memo = new CallMemo();
        // The caller's `_meta` rides along from here (21A-23): stage 8's and the record's predictions build the records
        // enforce would write, `meta` included (contracts draft 5.3).
        staged = Object.freeze({ decisionId, principal, role, tool, args, canonicalArgs, measure, plan: undefined, now, operationId, memo, ...carried });
        if (failed !== undefined) {
          would = { outcome: 'deny', stage: 'arguments', rules: [failed] };
          break evaluate;
        }

        // Stage 6: the clock alarm for a plan-gated tool (read without counting a refusal), then the plan checks.
        if (rule?.needsPlan === true && config.clockRefuses?.() === true) {
          would = { outcome: 'deny', stage: 'clock', rules: ['clock.unavailable'] };
          break evaluate;
        }
        let plan: PlanView | undefined;
        const planHandle = typeof handle === 'string' ? handle : undefined;
        if (rule?.needsPlan === true) {
          const check: PlanCheck =
            handle === undefined
              ? { ok: false, hint: 'invalid', rule: 'plan.required' }
              : planHandle !== undefined
                ? await plans.check({ handle: planHandle, principal, role, tool, args, measure, policyHash: policy, now, memo, alone: true })
                : { ok: false, hint: 'invalid', rule: 'plan.handle_not_string' };
          // The plan's limits were judged on this call alone: a limit tripped by it, or a pass, is that evaluation.
          if (check.ok || check.rule === 'plan.over_limits' || check.rule === 'plan.over_cap_limit') skipped.add('plan_usage');
          if (!check.ok) {
            would = { outcome: 'deny', stage: 'plan', rules: [check.rule] };
            break evaluate;
          }
          plan = check.plan;
        }
        // The keyed target hashes the engines see, every stored usage taken as zero (draft 2.5): no window is read.
        const read = hooks.usageAlone === undefined ? undefined : await hooks.usageAlone(staged);
        if (read !== undefined && !read.ok) {
          would = { outcome: 'deny', stage: 'arguments', rules: [read.rule] };
          break evaluate;
        }
        // Check 6: the rolling caps, on this call's measure alone.
        if (rollingCapsFor(rulebook, tool, role).length > 0) skipped.add('rolling_cap');
        if (read !== undefined && !read.capsHaveRoom) {
          would = { outcome: 'deny', stage: 'rolling_cap', rules: ['quota.rolling_cap'] };
          break evaluate;
        }
        staged = Object.freeze({
          ...staged,
          plan,
          ...(plan === undefined ? {} : { planHandle }),
          ...(read === undefined ? {} : { usage: read.view }),
        });

        // Stage 7: the rule engine, then the configured engine, told `mode: 'watch'`. A deny stops the loop, a hold doesn't;
        // the strictest outcome wins (deny over hold), and the engine that gave it is the stage. The context has enforce's
        // shape: no `remaining`, which 2.0 sets in neither mode (board decision 3, 2026-12-19).
        if (engines.length === 0) break evaluate;
        const session = hooks.session === undefined ? undefined : await hooks.session(staged);
        if (session !== undefined && !session.ok) return refuse(9, [session.rule], staged);
        if (session !== undefined) staged = Object.freeze({ ...staged, session: session.read });
        const ctx: CallContext = Object.freeze({
          decisionId,
          principal,
          role,
          tool: Object.freeze({ name: tool, sensitive: rule?.target?.sensitive === true, needsPlan: rule?.needsPlan === true }),
          args,
          canonicalArgs,
          ...(plan === undefined ? {} : { plan }),
          ...(read?.view.target === undefined ? {} : { target: read.view.target }),
          usedInWindow: read?.view.usedInWindow ?? 0,
          policyHash: policy,
          mode,
          now,
          ...(session === undefined ? {} : { session: sessionView(session.read.record, session.read.now) }),
        });
        staged = withContext(staged, ctx);
        const fired: string[] = [];
        const scored: Readonly<Record<string, number>>[] = [];
        const runs: EngineRun[] = [];
        let heldBy: Decision | undefined;
        let capped = false;
        for (const engine of engines) {
          const member = engine === ruleEngine ? 'rules' : 'engine';
          const decision = engine === ruleEngine ? runRuleEngine(ruleEngine, ctx, engineOptions) : await runEngine(engine, ctx, engineOptions);
          const before = fired.length;
          runs.push({ member, decision });
          for (const hit of decision.rulesFired) fired.push(hit.id);
          scored.push(decision.scores);
          capped ||= engineHitsOf(decision)?.capped === true;
          // The approval threshold was judged on this call's measure alone, unless a deny rule ended the rule engine first.
          if (engine === ruleEngine && decision.outcome !== 'deny' && (rule?.hold?.approvalThreshold ?? 0) > 0) skipped.add('approval_window');
          if (decision.outcome === 'deny') {
            would = { outcome: 'deny', stage: member, rules: decidingFirst(fired, before, decision.rulesFired), capped };
            break;
          }
          if (decision.outcome === 'hold') heldBy ??= decision;
          if (decision.outcome === 'hold' && would === undefined) would = { outcome: 'hold', stage: member, rules: fired, capped };
        }
        // A hold's rules are enforce's `held` record's (21A-fix16): the holders' IDs, in firing order without repeats,
        // whatever ran after the first holder; only a holder's own list can have been cut.
        if (would?.outcome === 'hold') {
          const holders = runs.filter((run) => run.decision.outcome === 'hold');
          would = { ...would, rules: holdRulesOf(holders), capped: holders.some((run) => engineHitsOf(run.decision)?.capped === true) };
        }
        staged = withScores(staged, scored);
        // Stage 8 isn't run: nothing is held. Its checks that need no stored state predict a refusal (draft 2.1 row 8).
        if (would?.outcome === 'hold' && heldBy !== undefined) {
          const refused = hooks.predictHold?.(staged, heldBy, runs);
          if (refused !== undefined) would = { outcome: 'deny', stage: 'hold', rules: [refused.rule, ...refused.also] };
        }
      }
      // The record: only for a call no earlier stage would refuse or hold, on the record enforce would write (draft 5.3).
      if (would === undefined && hooks.predictRecord?.(staged) === false) {
        would = { outcome: 'deny', stage: 'record', rules: ['record_too_large'] };
      }

      // The one forward: D9, then the unreserved commit and the dispatch; what enforce would have done goes on the record.
      const call: StagedCall = Object.freeze({
        ...staged,
        ...carried,
        watch: Object.freeze({
          forward: omitted ? undefined : copy,
          rulesFired: would?.rules ?? [],
          ...(would === undefined ? {} : { wouldBe: Object.freeze({ outcome: would.outcome, stage: would.stage }) }),
          ...(would?.capped === true ? { rulesCapped: true as const } : {}),
          ...(skipped.size === 0 ? {} : { cumulativeSkipped: Object.freeze([...skipped].sort()) }),
        }),
      });
      // D9 (19-09): a call the journal can't record isn't dispatched, in watch as in enforce (draft 2.7).
      const blocked = hooks.journal?.();
      if (blocked !== undefined) return refuse(9, [blocked.rule], call);
      const authorized = hooks.authorize === undefined || !recordsEvidence ? true : await hooks.authorize(call);
      // Nothing is reserved, so nothing to retry against.
      const outcome = await finish(typeof authorized === 'object' && authorized.kind === 'retry' ? false : authorized, call, would?.rules ?? []);
      return would !== undefined && outcome.outcome === 'allow' ? { ...outcome, wouldBe: would.outcome } : outcome;
    };

    if (mode === 'watch') return watched();

    // Without evidence (D-19-04) there is no record to commit: dispatch only.
    if (direct) {
      const copy = (sent as { readonly args: Record<string, unknown> }).args;
      const staged: StagedCall = Object.freeze({
        decisionId, principal, role, tool, args: copy, canonicalArgs: canonicalise(copy), argsAsSent: true,
        measure: 1, plan: undefined, now, operationId: decisionId, ...carried,
      });
      // D9 (19-09): a call the journal can't record isn't reserved or dispatched.
      const blocked = hooks.journal?.();
      if (blocked !== undefined) return refuse(9, [blocked.rule], staged);
      const reserved = hooks.reserve === undefined || !recordsEvidence ? true : await hooks.reserve(staged);
      // Nothing to reserve, so nothing to retry against.
      return finish(typeof reserved === 'object' && reserved.kind === 'retry' ? false : reserved, staged, []);
    }
    // D-18-37: full strict parsing for a tool with a rulebook entry; the
    // always-on checks only (prototype keys, own-property lookup, unknown keys
    // only where the schema says additionalProperties: false) otherwise.
    const parsed = rule === undefined ? parseSent(schema, raw, false) : parseStrict(schema, stripReserved(raw));
    if (!parsed.ok) return refuse(5, [`args.${parsed.reason}`]);
    // D-18-38: a target sent in another spelling than its canonical form is refused, or forwarded canonical.
    const variant = rule?.target === undefined ? { ok: true as const, args: parsed.args } : forwardTarget(rule.target, parsed.args);
    if (!variant.ok) return refuse(5, ['target.variant']);
    const measure = rule === undefined ? 1 : readMeasure(rule, variant.args);
    if (measure === undefined) {
      // Absent (D-18-34), or not a non-negative safe integer (D-18-39).
      const absent = resolvePointer(variant.args, rule!.measure!.arg) === MISSING;
      return refuse(5, [absent ? 'measure.missing' : 'measure.invalid']);
    }
    const canonicalArgs = canonicalise(variant.args);
    const args = Object.freeze(JSON.parse(canonicalArgs) as Record<string, unknown>);
    // The target's pure checks (shape, at most 256 elements, pattern; SP-4) stay at stage 5; the
    // keyed usage reads wait until the plan check has passed (R1-A-5).
    if (rule?.target !== undefined) {
      const found = targetOfCall(rule.target, args);
      if (!found.ok) return refuse(5, [`target.${found.reason}`]);
    }

    const operationId = input.operationId ?? decisionId;
    // The call's memo: each keyed digest is computed once for every stage and attempt (P1-3).
    const memo = new CallMemo();
    const base: StagedCall = Object.freeze({
      decisionId, principal, role, tool, args, canonicalArgs, measure, plan: undefined, now, operationId, memo, ...carried,
    });

    // D-18-51: while the clock alarm is active, a call that needs a plan is refused before
    // anything reads or uses a plan, its reconcile included: it is retryable once the clock catches up.
    if (rule?.needsPlan === true && config.clockRefuses?.() === true) {
      return { stage: 6, outcome: 'deny', rulesFired: ['clock.unavailable'], result: clockUnavailable(decisionId), call: base };
    }

    // Direct-call reconcile (ADR-003 §5.9): a retry carrying an operation ID
    // gets the recorded outcome, or completes the uncertain one, never a second reservation.
    if (input.operationId !== undefined && hooks.reconcile !== undefined) {
      const known = await hooks.reconcile(base);
      if (known !== undefined) return finish(known, base, []);
    }

    // Stages 6 to 9 take the person's turn when the call reserves against counters it shares with the
    // person's other calls (D-18-46). The turn ends before stage 8 and before dispatch, and on any refusal or throw.
    // D-19-09: the turn ends once the reservation is queued; the call waits for the disk outside it, and a
    // batch that failed at the flush (one it read never reached the disk) runs stages 6 to 9 again.
    const person = rule !== undefined && sharesCounters(rule, tool, role) ? principal.userKey : undefined;
    let staged: StagedCall = base;
    let fired: string[] = [];
    let held: Decision | undefined;
    // Stage 7's answers, one per engine that ran: every holder counts (contracts draft 4), not the first only.
    let runs: EngineRun[] = [];
    let attempt = 0;
    // D9 (19-09): the journal's answer when it can't record the call.
    let blocked: { readonly rule: string } | undefined;
    for (;;) {
      if (person !== undefined) {
        const turn = queue.enter(person);
        if (turn === false) return refuse(6, ['quota.queue_full'], base);
        if (turn !== true) await turn;
      }
      let reserved: Exclude<ReserveOutcome, { readonly kind: 'retry' }> | undefined;
      try {
        for (; attempt < MAX_RESERVE_ATTEMPTS; attempt += 1) {
          // Stage 6: plan checks.
          let plan: PlanView | undefined;
          const planHandle = typeof handle === 'string' ? handle : undefined;
          if (rule?.needsPlan === true) {
            if (handle === undefined) {
              return { stage: 6, outcome: 'deny', rulesFired: ['plan.required'], result: planRequired(decisionId), call: base };
            }
            const check: PlanCheck =
              planHandle !== undefined
                ? await plans.check({ handle: planHandle, principal, role, tool, args, measure, policyHash: policy, now, memo })
                : { ok: false, hint: 'invalid', rule: 'plan.handle_not_string' };
            if (!check.ok) {
              // D-18-41: a cap-derived limit is never hinted at.
              const result = check.generic === true ? genericRefusal(decisionId) : planHint(check.hint, decisionId);
              return { stage: 6, outcome: 'deny', rulesFired: [check.rule], result, call: base };
            }
            plan = check.plan;
          }
          // Usage, only once the plan check has passed (R1-A-5); a target it refuses is a stage-5 refusal.
          const read = hooks.usage === undefined ? undefined : await hooks.usage(base);
          if (read !== undefined && !read.ok) return refuse(5, [read.rule], base);
          // Check 6: the per-person rolling caps have room. Always the generic refusal: a rolling cap is
          // secret, and refused probes with different measures would bracket its room for free (D-18-41).
          if (read !== undefined && !read.capsHaveRoom) return refuse(plan === undefined ? 9 : 6, ['quota.rolling_cap'], base);
          const session = hooks.session === undefined || engines.length === 0 ? undefined : await hooks.session(base);
          if (session !== undefined && !session.ok) return refuse(9, [session.rule], base);

          staged = Object.freeze({
            ...base,
            plan,
            ...(plan === undefined ? {} : { planHandle }),
            ...(read === undefined ? {} : { usage: read.view }),
            ...(session === undefined ? {} : { session: session.read }),
          });

          // Stage 7: argument-dependent hard rules (the rule engine), then the configured engine.
          fired = [];
          runs = [];
          if (engines.length > 0) {
            const ctx: CallContext = Object.freeze({
              decisionId,
              principal,
              role,
              tool: Object.freeze({
                name: tool,
                sensitive: rule?.target?.sensitive === true,
                needsPlan: rule?.needsPlan === true,
              }),
              args,
              canonicalArgs,
              ...(plan === undefined ? {} : { plan }),
              ...(read?.view.target === undefined ? {} : { target: read.view.target }),
              usedInWindow: read?.view.usedInWindow ?? 0,
              policyHash: policy,
              mode,
              now,
              ...(session === undefined ? {} : { session: sessionView(session.read.record, session.read.now) }),
            });
            const scored: Readonly<Record<string, number>>[] = [];
            let capped = false;
            for (const engine of engines) {
              // P1-6: the built-in rule engine runs directly; a configured RiskEngine keeps every guard.
              const decision =
                engine === ruleEngine ? runRuleEngine(ruleEngine, ctx, engineOptions) : await runEngine(engine, ctx, engineOptions);
              const before = fired.length;
              runs.push({ member: engine === ruleEngine ? 'rules' : 'engine', decision });
              for (const hit of decision.rulesFired) fired.push(hit.id);
              scored.push(decision.scores);
              capped ||= engineHitsOf(decision)?.capped === true;
              if (decision.outcome === 'deny') {
                return refuse(7, decidingFirst(fired, before, decision.rulesFired), withScores(staged, scored), capped);
              }
              if (decision.outcome === 'hold') held ??= decision;
            }
            staged = withContext(withScores(staged, scored), ctx);
          }
          // Stage 8 runs after the turn: a hold reserves nothing.
          if (held !== undefined) break;

          // D9 (19-09): nothing is reserved for a call the journal can't record.
          blocked = hooks.journal?.();
          if (blocked !== undefined) break;

          // Stage 9: the reservation commit; a conflict runs stages 6 to 9 again on fresh state.
          const outcome = hooks.reserve === undefined ? true : await hooks.reserve(staged, read?.snapshot);
          if (typeof outcome === 'object' && outcome.kind === 'retry') continue;
          reserved = outcome;
          break;
        }
      } finally {
        if (person !== undefined) queue.leave(person);
      }

      // Stage 8: hold admission, unless the journal can't record the hold (D9, 19-09).
      if (held !== undefined) {
        const d9 = hooks.journal?.();
        if (d9 !== undefined) return refuse(8, [d9.rule], staged);
        // A hold forwards nothing and seals no `_meta` (draft 3.6): every received key is counted as dropped.
        const result = hooks.admitHold === undefined ? genericRefusal(decisionId) : await hooks.admitHold(nothingForwarded(staged), held, runs);
        return { stage: 8, outcome: 'hold', rulesFired: fired, result };
      }
      if (blocked !== undefined) return refuse(9, [blocked.rule], staged);
      // Contention on the same counters past every attempt (writers in other processes): nothing was reserved.
      if (reserved === undefined) return refuse(9, ['quota.contention'], staged);
      // D-19-09: the reservation was only queued; dispatch waits for the disk, outside the turn.
      if (typeof reserved === 'object' && reserved.kind === 'reserved' && reserved.durable !== undefined) {
        const landed = await reserved.durable;
        if (landed.kind === 'refused') return refuse(9, [landed.rule], staged);
        if (landed.kind === 'retry') {
          attempt += 1;
          continue;
        }
      }
      // Stage 9's end: dispatch, outside the turn.
      return finish(reserved, staged, fired);
    }
  };
}

/**
 * Stage 7's scores (contracts draft 5.2): every engine's merged by maximum per name, the first 16 names in sorted
 * order; undefined when there are none.
 */
export function mergeScores(parts: readonly Readonly<Record<string, number>>[]): Readonly<Record<string, number>> | undefined {
  const best = new Map<string, number>();
  for (const part of parts) {
    for (const name of Object.keys(part)) {
      const value = part[name]!;
      const seen = best.get(name);
      if (seen === undefined || value > seen) best.set(name, value);
    }
  }
  if (best.size === 0) return undefined;
  const merged: Record<string, number> = Object.create(null);
  for (const name of [...best.keys()].sort().slice(0, PERSISTED_LIMITS.scores)) merged[name] = best.get(name)!;
  return Object.freeze(merged);
}

/**
 * A stage 7 refusal's rules in the order a record keeps them (contracts draft 5.3): the rule that decided first (the
 * denying engine's first critical hit, else its first hit), then the other critical hits in firing order, then the
 * rest. `fired` is every engine's hits in firing order and `from` where the denying engine's begin; v1 §3.3 rule 6
 * already puts one engine's critical hits first.
 */
export function decidingFirst(fired: readonly string[], from: number, hits: readonly RuleHit[]): readonly string[] {
  const deciding = hits.find((hit) => hit.severity === 'critical') ?? hits[0];
  if (deciding === undefined) return fired;
  const at = from + hits.indexOf(deciding);
  const critical = new Set<number>();
  hits.forEach((hit, index) => {
    if (hit.severity === 'critical' && from + index !== at) critical.add(from + index);
  });
  return [fired[at]!, ...fired.filter((_, index) => critical.has(index)), ...fired.filter((_, index) => index !== at && !critical.has(index))];
}

/**
 * A hold's rules (contracts draft 4, "Its rules"): the union of the holding engines' rule IDs, in firing order without
 * repeats. Enforce's `held` record lists exactly these, and a watch hold's record predicts them (draft 2.1, 2.2): an
 * engine that didn't hold adds nothing.
 *
 * @since v2.0 (Phase 21)
 */
export function holdRulesOf(holders: readonly EngineRun[]): string[] {
  return [...new Set(holders.flatMap((run) => run.decision.rulesFired.map((hit) => hit.id)))];
}

/** The call with stage 7's scores; unchanged when there are none. */
function withScores(call: StagedCall, parts: readonly Readonly<Record<string, number>>[]): StagedCall {
  const scores = mergeScores(parts);
  return scores === undefined ? call : Object.freeze({ ...call, scores });
}

/**
 * The canonical form of the arguments sent with `hold_id`, for the
 * check-back's content-hash comparison (ADR-003 §5.5): reserved names
 * stripped, the always-on checks of {@link parseLoose} only, never
 * `required`. Undefined when nothing else was sent; null when they don't parse.
 */
function checkBackArgs(schema: StrictSchema, raw: unknown): string | null | undefined {
  const rest = stripReserved(raw as Record<string, unknown>);
  if (Object.keys(rest).length === 0) return undefined;
  if (!isPlainPrototype(raw as object)) return null;
  const parsed = parseLoose(schema, rest);
  return parsed.ok ? canonicalise(parsed.args) : null;
}

/** Compare-and-set attempts of stages 6 to 9 before the generic refusal. */
export const MAX_RESERVE_ATTEMPTS = 64;

/**
 * Dispatch under a committed reservation: abort and settle as `timeout` once
 * the handler timeout passes; a result that comes later still settles, as
 * `late`, unless it is the failure the backend made from that abort
 * ({@link isNoAnswer}): the tool never answered, so the call stays uncertain
 * (20-FIX-2). A thrown error settles as `error`, and one after the
 * timeout settles nothing. One promise and at most one timer (P1-9):
 * whichever of the dispatch and the timer comes first decides. The
 * pipeline's dispatch and an approved hold's run (18-11) both use it.
 *
 * `track`, when given, is handed a promise as the call is dispatched. It
 * settles, and never rejects, once the tool's answer, on time or late, has
 * been settled (its records committed) or dropped; never, when the tool
 * never answers. Shutdown's step 2 waits on it, so a late result is written
 * before step 4 fixes the drain's target (§15.1; 20-RV-2). `decided`, which
 * never rejects either, settles once the call has an outcome to record: the
 * tool's answer or failure, or its handler timeout. A copy replaced by a newer
 * configuration waits for that without a limit, and for the rest within its
 * bound (22-15).
 *
 * `check`, when given, is asked once for an answer that came in time, before
 * its settlement (21C contracts §1.4). The handler timeout is over by then:
 * the tool did answer. The call counts as work in flight until it is settled.
 *
 * @since v2.0 (Phase 18)
 */
export function dispatchReserved(
  dispatch: (call: StagedCall, signal: AbortSignal) => Promise<CallToolResult>,
  staged: StagedCall,
  signal: AbortSignal,
  reserved: Reserved,
  track?: (answered: Promise<void>, decided: Promise<void>) => void,
  check?: AnswerCheck,
): Promise<CallToolResult> {
  const controller = new AbortController();
  const onAbort = (): void => controller.abort(signal.reason);
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  const limit = reserved.timeoutMs;
  return new Promise<CallToolResult>((answer, fail) => {
    let decided = false;
    let markDecided!: () => void;
    const outcome = new Promise<void>((resolve) => (markDecided = resolve));
    const settle = (settlement: Settlement): Promise<unknown> => {
      const settled = reserved.settle(settlement);
      markDecided();
      settled.then((result) => answer(result!), fail);
      return settled;
    };
    const timer =
      limit === undefined
        ? undefined
        : setTimeout(() => {
            decided = true;
            signal.removeEventListener('abort', onAbort);
            controller.abort();
            void settle({ kind: 'timeout' });
          }, limit);
    const decide = (settlement: Settlement | Promise<Settlement>): Promise<unknown> => {
      decided = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      return settlement instanceof Promise ? settlement.then(settle) : settle(settlement);
    };
    let running: Promise<CallToolResult>;
    try {
      running = dispatch(staged, controller.signal);
    } catch (error: unknown) {
      // A dispatch that throws at once rejects the call, and no timeout settles after it.
      clearTimeout(timer);
      throw error;
    }
    const answered: Promise<unknown> = running.then(
      (result) => {
        if (!decided) return decide(check?.(staged, result, handled) ?? { kind: 'result', result });
        // A result after the timeout still settles; settle never rejects. The failure the backend made from this
        // timeout's own abort is no answer from the tool: dropped, as a rejection is (20-FIX-2).
        return isNoAnswer(result) ? undefined : reserved.settle({ kind: 'late', result });
      },
      (error: unknown) => (decided ? undefined : decide({ kind: 'error', error })),
    );
    // Handed over at dispatch, so no waiter sees the backend answer before its settlement is registered. A settle that
    // rejects (an unreserved call's thrown error) has already rejected the call itself.
    const handled: Promise<void> = answered.then(noop, noop);
    track?.(handled, outcome);
  });
}

/**
 * Checks a tool's answer before it is settled, and gives the settlement: the copy that is recorded and returned, and what
 * was found. It never throws or rejects. Undefined for an answer that isn't checked: it is settled as it is, at once.
 * `settled` resolves, and never rejects, once the settlement is over and the caller has an answer.
 *
 * @since v2.0 (Phase 21)
 */
export type AnswerCheck = (call: StagedCall, result: CallToolResult, settled: Promise<void>) => Promise<Settlement> | undefined;

const noop = (): void => undefined;

type LooseSchema = StrictSchema & { readonly additionalProperties?: unknown };

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_DEPTH = 64;

class LooseRefusal {
  constructor(readonly reason: StrictReason) {}
}

/**
 * The checks every tool gets (D-18-37; ADR-003 §5a): a deep copy into
 * null-prototype objects; `__proto__`, `constructor` and `prototype` refused
 * at any depth; nesting past 64 refused; only JSON values (a `Date`, a class
 * instance or a function is refused); an unknown key refused only where the
 * schema says `additionalProperties: false`, looked up with `Object.hasOwn`.
 * `required` and types stay the tool's own business.
 *
 * @since v2.0 (Phase 18)
 */
export function parseLoose(schema: StrictSchema, raw: unknown): StrictResult {
  return loose(schema, raw, false, undefined);
}

/**
 * {@link parseLoose} over the arguments as sent, the reserved names left out
 * at the top level, in one copy (P1-5). `forTool`: the copy goes to the tool
 * as is, so it is built as `JSON.parse` builds the canonical form's copy:
 * plain objects, and -0 as 0; only its keys keep the order sent. Otherwise
 * null-prototype objects, as {@link parseLoose} makes.
 */
function parseSent(schema: StrictSchema, raw: Record<string, unknown>, forTool: boolean): StrictResult {
  return loose(schema, raw, forTool, RESERVED_ARGUMENTS);
}

function loose(schema: StrictSchema, raw: unknown, forTool: boolean, skip: readonly string[] | undefined): StrictResult {
  try {
    return { ok: true, args: looseValue(schema as LooseSchema, raw, 1, forTool, skip) as Record<string, unknown> };
  } catch (error) {
    if (error instanceof LooseRefusal) return { ok: false, reason: error.reason };
    throw error;
  }
}

function looseValue(schema: LooseSchema, value: unknown, depth: number, forTool: boolean, skip?: readonly string[]): unknown {
  if (depth > MAX_DEPTH) throw new LooseRefusal('too_deep');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new LooseRefusal('not_finite');
    // The canonical form writes -0 as 0; the tool's copy says the same.
    return forTool && value === 0 ? 0 : value;
  }
  if (Array.isArray(value)) return value.map((item) => looseValue((schema.items ?? {}) as LooseSchema, item, depth + 1, forTool));
  if (typeof value !== 'object') throw new LooseRefusal('wrong_type');
  if (!isPlainPrototype(value)) throw new LooseRefusal('wrong_type');
  const properties = schema.properties;
  const closed = schema.additionalProperties === false;
  // A forbidden key never reaches the copy, so a plain object takes no `__proto__` assignment.
  const out = (forTool ? {} : Object.create(null)) as Record<string, unknown>;
  for (const key of Object.keys(value)) {
    if (skip?.includes(key) === true) continue;
    if (FORBIDDEN_KEYS.has(key)) throw new LooseRefusal('forbidden_key');
    const known = properties !== undefined && Object.hasOwn(properties, key);
    if (!known && closed) throw new LooseRefusal('unknown_key');
    out[key] = looseValue((known ? properties[key]! : {}) as LooseSchema, (value as Record<string, unknown>)[key], depth + 1, forTool);
  }
  return out;
}

/**
 * Refuse a tool whose input schema declares a reserved argument
 * (`plan_handle`, `hold_id`; ADR-003 §2, D-18-17). Startup check.
 *
 * @since v2.0 (Phase 18)
 */
export function reservedArgumentOf(inputSchema: unknown): string | undefined {
  const properties = ownValue(inputSchema, 'properties');
  if (!isRecord(properties)) return undefined;
  return RESERVED_ARGUMENTS.find((name) => Object.hasOwn(properties, name));
}
