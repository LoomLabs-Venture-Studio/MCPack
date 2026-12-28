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
 * | `pending` | `HeldResult` again (`expired` once past its expiry, before the sweep) |
 * | `executing` | `HeldResult` with the fixed "approved and running" text |
 * | `completed`, `failed` | the stored result, its `_meta` filtered (contracts draft 3.7), while kept; then `HoldStatusResult` from the tombstone (a `failed` hold that was never sent has its own text) |
 * | `uncertain`, `not_done`, `denied`, `expired`, `closed` | `HoldStatusResult` with its fixed text (an `expired` hold a changed tool server ended has its own) |
 * | `refused` | the plan hint for its reason; the generic refusal for `tool_not_available`, `request_unreadable`, `caller_inactive`, and for a run a secret limit refused (D-18-41); the fixed "rules changed" and "tool server changed" texts |
 *
 * Past its tombstone's end the hold ID is unknown.
 *
 * **A stored result is handed out only once it is on disk** (21B, PR 5c). What
 * is read here may be queued, or written by another copy, and not on disk yet:
 * if that batch then failed, the agent would have the result of a run whose
 * settlement never happened, and a text saying that usage was given back.
 * So the result is marked with the hold it was read from
 * ({@link storedAnswerOf}), and the gate sends it only after the check-back's
 * own `denied` record has landed in a batch that expects that version. If the
 * hold moved, the check-back is made again; if the batch fails or isn't on
 * disk in time, the agent gets the "approved and running" text and can ask
 * again. Every other answer's record stays best effort.
 *
 * @since v2.0 (Phase 18)
 */
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { Principal } from '../contracts.js';
import { filterResultMeta } from '../meta/result.js';
import { genericRefusal, PLAN_HINT_TEXTS } from '../pipeline/refusals.js';
import { principalDigest } from '../plans/plan-store.js';
import type { PlanHint } from '../pipeline/refusals.js';
import { heldResult } from './admit.js';
import { matchesContentHash, neverSent } from './hold-store.js';
import type { HoldRefusal, HoldStore, ReadHold } from './hold-store.js';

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
const REFUSAL_HINTS: Readonly<Partial<Record<HoldRefusal, PlanHint>>> = Object.freeze({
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

/** The hold a stored result was read from: its record's key and version, and what the agent gets when that isn't known to be on disk. */
export interface StoredAnswer {
  readonly key: string;
  readonly version: number;
  readonly unconfirmed: CallToolResult;
}

const STORED_ANSWERS = new WeakMap<CallToolResult, StoredAnswer>();

/**
 * Where a check-back's answer was read from, when it is a run's stored result (module comment); undefined for every
 * other answer, whatever its text says.
 *
 * @since v2.0 (Phase 21)
 */
export function storedAnswerOf(result: CallToolResult): StoredAnswer | undefined {
  return STORED_ANSWERS.get(result);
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
   * arguments. `caller` is the keyed digest of the caller's quota key: the
   * record keeps only that (R1-C-4).
   */
  const own = (input: CheckBackInput, caller: string, found: ReadHold | undefined, now: number): ReadHold | undefined => {
    if (found === undefined) return undefined;
    const { record } = found;
    if (record.principalKey !== caller || record.tool !== input.tool) return undefined;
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
    const caller = principalDigest(holds.principalKey(), input.principal);
    let hold = own(input, caller, await holds.read(id), now);
    if (hold === undefined) hold = own(input, caller, await holds.read(id, { fresh: true }), now);
    if (hold === undefined) return genericRefusal(decisionId);

    const { record } = hold;
    const running = (): CallToolResult => heldResult(id, decisionId, record.expiresAt, `${HOLD_TEXTS.running} (decision ${decisionId})`);
    switch (record.status) {
      case 'pending':
        if (now >= record.expiresAt) return holdStatusResult('expired', id, decisionId, HOLD_TEXTS.expired);
        return heldResult(id, decisionId, record.expiresAt);
      case 'executing':
        return running();
      case 'completed':
      case 'failed': {
        const kept = record.resultUntil === undefined || now < record.resultUntil;
        const stored = kept ? await holds.readResult(id, hold) : undefined;
        // Filtered at delivery (21A-24a; contracts draft 3.7): a result sealed before Phase 21 was stored as the tool
        // answered it.
        if (stored !== undefined) {
          const answer = filterResultMeta(stored);
          STORED_ANSWERS.set(answer, { key: hold.key, version: hold.version, unconfirmed: running() });
          return answer;
        }
        return holdStatusResult(record.status, id, decisionId, HOLD_TEXTS[neverSent(record) ? 'not_sent' : record.status]);
      }
      case 'refused': {
        if (record.refusal === 'rules_changed' || record.refusal === 'upstream_changed') return holdStatusResult('refused', id, decisionId, HOLD_TEXTS[record.refusal]);
        // A secret limit refused the run: no hint that would reveal it (D-18-41).
        const hint = record.refusal === undefined || record.genericAnswer === true ? undefined : REFUSAL_HINTS[record.refusal];
        if (hint === undefined) return genericRefusal(decisionId);
        return holdStatusResult('refused', id, decisionId, PLAN_HINT_TEXTS[hint]);
      }
      case 'uncertain':
      case 'not_done':
      case 'denied':
        return holdStatusResult(record.status, id, decisionId, HOLD_TEXTS[record.status]);
      case 'expired':
      case 'closed':
        return holdStatusResult(record.status, id, decisionId, HOLD_TEXTS[record.refusal === 'upstream_changed' ? record.refusal : 'expired']);
      /* v8 ignore next 2 -- 'approved' is a plan hold's status, and plan holds never reach here */
      default:
        return genericRefusal(decisionId);
    }
  };
}
