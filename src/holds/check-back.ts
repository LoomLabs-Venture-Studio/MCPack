/**
 * Stage 3: the agent's check-back (ADR-003 §5.5; D-18-02).
 *
 * A call carrying `hold_id` is a status check. It never runs anything and
 * never reserves anything: it only reads state, so repeating or replaying it
 * changes nothing. It sits after the role check and before every other
 * stage, so it needs no plan and may leave out required arguments; a
 * `plan_handle` is ignored. Arguments that are sent must have the hold's
 * keyed content hash.
 *
 * The hold must be a call hold of the caller's principal, for this tool;
 * otherwise the answer is the unknown-hold answer (the generic refusal), the
 * same text on the same path as a hold that doesn't exist (CB-2, H-7). Before
 * answering "unknown", the hold is read again fresh (QA M1).
 *
 * | Hold | Answer |
 * |---|---|
 * | `pending` | `HeldResult` again (`expired` once past its expiry, before the sweep, when no approval can land any more) |
 * | `executing` | `HeldResult` with the fixed "approved and running" text |
 * | `completed`, `failed` | the stored result, its `_meta` filtered (contracts draft 3.7), while kept; then `HoldStatusResult` from the tombstone (a `failed` hold that was never sent has its own text) |
 * | `uncertain`, `not_done`, `denied`, `expired`, `closed` | `HoldStatusResult` with its fixed text (an `expired` hold a changed tool server ended has its own) |
 * | `refused` | the plan hint for its reason; the generic refusal for `tool_not_available`, `request_unreadable`, `caller_inactive`, and for a run a secret limit refused (D-18-41); the fixed "rules changed" and "tool server changed" texts; a `policy_changed` hold that had no plan has the `expired` hold's text |
 *
 * A stored result that doesn't open (its request key isn't loaded any more,
 * or it is damaged) is answered as one that is no longer kept.
 *
 * Past its tombstone's end the hold ID is unknown.
 *
 * **Only what is on disk is told** (Phase 22). A decision, a refusal, an
 * operator's settlement or the start of a run may be queued in this copy, or
 * appended by another one and not flushed: it can still be lost, and another
 * approver then decides otherwise. So the answer comes from an `onDisk` read:
 * without what is queued, the hold is held or running as it is on disk, and
 * another copy's batch is flushed first. When it can't be flushed in time, the
 * agent hears what was so before that batch, and can ask again.
 *
 * **Two answers need the check-back's own record on disk** (21B, PR 5c): a
 * stored result, and `expired` for a hold that is still pending past its time.
 * They are marked with the hold they were read from ({@link toConfirm}), and
 * the gate sends them only after the check-back's `denied` record has landed
 * in a batch that expects that version. For a result this shows that the run's
 * end is on disk; for `expired`, that no approval made in time is still on its
 * way: a run's start is refused once a batch is written past the hold's time.
 * If the hold moved, the check-back is made again; if the batch fails or isn't
 * on disk in time, the agent gets the text for a call that is running, or
 * held, and can ask again. Every other answer's record stays best effort.
 * With sessions in use, a stored result's batch also joins the tool to the
 * caller's session, and one that moved counts as the hold does (Phase 21C).
 *
 * @since v2.0 (Phase 18)
 */
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { Principal } from '../contracts.js';
import { SealOpenError } from '../crypto/seal.js';
import { filterResultMeta } from '../meta/result.js';
import { genericRefusal, PLAN_HINT_TEXTS } from '../pipeline/refusals.js';
import { pseudonymsOf } from '../plans/plan-store.js';
import type { PlanHint } from '../pipeline/refusals.js';
import { heldResult } from './admit.js';
import { matchesContentHash, neverSent } from './hold-store.js';
import type { CallHoldRecord, HoldStore, KnownHoldRefusal, ReadHold } from './hold-store.js';

/**
 * The fixed hold texts of a check-back (ADR-003 §1 "Hold texts", §5.5).
 *
 * @since v2.0 (Phase 18)
 */
export const HOLD_TEXTS = Object.freeze({
  running:
    'HELD: This call was approved and is running. Check back shortly: call the same tool again with only the hold_id argument. That never runs the call a second time.',
  completed: 'This call ran. Its result is no longer kept.',
  failed: 'This call ran and returned an error. Its result is no longer kept.',
  not_sent:
    'This call was approved but never sent to the tool server, so it did not run. Its usage was given back. Call the tool again to ask for a new approval.',
  uncertain:
    'The outcome of this call is unknown. MCPack will not run it again by itself; an operator may settle it or run it again.',
  not_done: 'An operator found that this call did not take effect. Call the tool again to ask for a new approval.',
  denied: 'This call was not approved. It did not run.',
  expired: 'This hold has expired and the call did not run. Call the tool again to ask for a new approval.',
  rules_changed: 'The rules changed after this call was approved, so it did not run.',
  upstream_changed:
    "This call did not run. The tool server it was held for, or MCPack's access to it, has changed. Call the tool again to ask for a new approval.",
});

/** The plan hint a refused hold's reason maps to (ADR-003 §5.5). */
const REFUSAL_HINTS: Readonly<Partial<Record<KnownHoldRefusal, PlanHint>>> = Object.freeze({
  plan_expired: 'expired',
  policy_changed: 'expired',
  over_limits: 'over_limits',
});

type StatusName = 'completed' | 'failed' | 'uncertain' | 'not_done' | 'refused' | 'denied' | 'expired' | 'closed';

/**
 * ADR-004 `HoldStatusResult` on the wire: its JSON as one text item, not an error.
 *
 * @since v2.0 (Phase 18)
 */
export function holdStatusResult(status: StatusName, holdId: string, decisionId: string, message: string): CallToolResult {
  return {
    content: [
      { type: 'text', text: JSON.stringify({ status, hold_id: holdId, decision: decisionId, message: `${message} (decision ${decisionId})` }) },
    ],
  };
}

/** The hold an answer was read from: its record's key and version, and what the agent gets when the record that must confirm it doesn't land. */
export interface AnswerToConfirm {
  readonly key: string;
  readonly version: number;
  readonly unconfirmed: CallToolResult;
  /** It is a run's stored result, so handing it out joins the tool to the caller's session; MCPack's own words don't. */
  readonly stored: boolean;
}

const TO_CONFIRM = new WeakMap<CallToolResult, AnswerToConfirm>();

/**
 * Where a check-back's answer was read from, when it is sent only once the check-back's record is on disk (module
 * comment); undefined for every other answer, whatever its text says.
 *
 * @since v2.0 (Phase 21)
 */
export function toConfirm(result: CallToolResult): AnswerToConfirm | undefined {
  return TO_CONFIRM.get(result);
}

/** What stage 3 passes the check-back. `canonicalArgs`: undefined when none were sent, null when they don't parse. */
export interface CheckBackInput {
  readonly decisionId: string;
  readonly principal: Principal;
  readonly role: string | undefined;
  readonly tool: string;
  readonly holdId: unknown;
  readonly canonicalArgs?: string | null | undefined;
}

/**
 * Build stage 3's hook over a hold store.
 *
 * @since v2.0 (Phase 18)
 */
export function createCheckBack(holds: HoldStore): (input: CheckBackInput) => Promise<CallToolResult> {
  /**
   * The hold, if it is this caller's call hold for this tool, with matching
   * arguments. `callers` are the keyed digests of the caller's quota key: the
   * record keeps only one of them (R1-C-4), under the principal key of its
   * time when a change of that key couldn't give it the new one.
   */
  const own = (input: CheckBackInput, callers: ReadonlySet<string>, found: ReadHold | undefined, now: number): ReadHold | undefined => {
    if (found === undefined) return undefined;
    const { record } = found;
    if (!callers.has(record.principalKey) || record.tool !== input.tool) return undefined;
    if (record.tombstoneUntil !== undefined && now >= record.tombstoneUntil) return undefined;
    if (input.canonicalArgs === null) return undefined;
    if (
      input.canonicalArgs !== undefined &&
      !matchesContentHash(holds.contentKey(), input.tool, input.canonicalArgs, record.contentHash)
    ) {
      return undefined;
    }
    return found;
  };

  return async (input) => {
    const { decisionId } = input;
    const now = holds.now();
    // One path for every ID: the keyed digests and the reads, whatever it looks like.
    const id = typeof input.holdId === 'string' ? input.holdId : '';
    const callers = pseudonymsOf(holds.principalKey(), input.principal);
    let hold = own(input, callers, await holds.read(id), now);
    if (hold === undefined) hold = own(input, callers, await holds.read(id, { fresh: true }), now);
    if (hold === undefined) return genericRefusal(decisionId);

    const heldAs = ({ expiresAt }: CallHoldRecord): CallToolResult => heldResult(id, decisionId, expiresAt);
    const running = ({ expiresAt }: CallHoldRecord): CallToolResult => heldResult(id, decisionId, expiresAt, `${HOLD_TEXTS.running} (decision ${decisionId})`);
    const confirmed = (answer: CallToolResult, { key, version }: ReadHold, unconfirmed: CallToolResult, stored: boolean): CallToolResult => {
      TO_CONFIRM.set(answer, { key, version, unconfirmed, stored });
      return answer;
    };
    /** The run's stored result, while it is kept. */
    const resultOf = async (read: ReadHold): Promise<CallToolResult | undefined> => {
      const { record } = read;
      if ((record.status !== 'completed' && record.status !== 'failed') || (record.resultUntil !== undefined && now >= record.resultUntil)) return undefined;
      let stored: CallToolResult | undefined;
      try {
        stored = await holds.readResult(id, read);
      } catch (error) {
        if (!(error instanceof SealOpenError)) throw error;
        return undefined;
      }
      // Filtered at delivery (21A-24a; contracts draft 3.7): a result sealed before Phase 21 was stored as the tool
      // answered it.
      return stored === undefined ? undefined : confirmed(filterResultMeta(stored), read, running(record), true);
    };
    /** What was so before the hold's last change: nothing newer is known to be on disk. */
    const before = (record: CallHoldRecord): CallToolResult => {
      const last = record.executions.at(-1);
      if (last === undefined || (last.outcome === 'running' && record.executions.length === 1)) return heldAs(record);
      if (last.outcome === 'running' || last.outcome === 'settled_done' || last.outcome === 'settled_not_done') return holdStatusResult('uncertain', id, decisionId, HOLD_TEXTS.uncertain);
      return running(record);
    };

    // A result waits for its own record, so it is read with what is queued too. All else is told as it is on disk.
    const result = await resultOf(hold);
    if (result !== undefined) return result;
    try {
      const onDisk = own(input, callers, await holds.read(id, { onDisk: true }), now);
      // Only queued so far, or gone since: as an unknown hold.
      if (onDisk === undefined) return genericRefusal(decisionId);
      hold = onDisk;
    } catch {
      return before(hold.record);
    }

    const { record } = hold;
    switch (record.status) {
      case 'pending':
        if (now >= record.expiresAt) return confirmed(holdStatusResult('expired', id, decisionId, HOLD_TEXTS.expired), hold, heldAs(record), false);
        return heldAs(record);
      case 'executing':
        return running(record);
      case 'completed':
      case 'failed':
        // The run may have ended between the two reads.
        return (await resultOf(hold)) ?? holdStatusResult(record.status, id, decisionId, HOLD_TEXTS[neverSent(record) ? 'not_sent' : record.status]);
      case 'refused': {
        if (record.refusal === 'rules_changed' || record.refusal === 'upstream_changed') return holdStatusResult('refused', id, decisionId, HOLD_TEXTS[record.refusal as 'rules_changed' | 'upstream_changed']);
        // A secret limit refused the run: no hint that would reveal it (D-18-41).
        const hint = record.refusal === undefined || record.genericAnswer === true ? undefined : REFUSAL_HINTS[record.refusal as KnownHoldRefusal];
        if (hint === undefined) return genericRefusal(decisionId);
        // A call that needed no plan has none to declare again: it is asked for again, as after an expiry.
        const noPlan = record.planId === null && record.refusal === 'policy_changed';
        return holdStatusResult('refused', id, decisionId, noPlan ? HOLD_TEXTS.expired : PLAN_HINT_TEXTS[hint]);
      }
      case 'uncertain':
      case 'not_done':
      case 'denied':
        return holdStatusResult(record.status, id, decisionId, HOLD_TEXTS[record.status]);
      case 'expired':
      case 'closed':
        return holdStatusResult(record.status, id, decisionId, HOLD_TEXTS[record.refusal === 'upstream_changed' ? 'upstream_changed' : 'expired']);
      /* v8 ignore next 2 -- 'approved' is a plan hold's status, and plan holds never reach here */
      default:
        return genericRefusal(decisionId);
    }
  };
}
