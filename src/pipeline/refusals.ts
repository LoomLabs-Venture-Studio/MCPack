/**
 * The fixed wire texts of the decision pipeline (ADR-003 §1, §6; R-9;
 * D-18-15). Every text is fixed: the only variable part is the random
 * decision ID every refusal carries. No text names a limit, a count, a plan
 * ID, a tool, a target, a rule or any value from the plan, the rulebook or
 * the request.
 *
 * @since v2.0 (Phase 18)
 */
import { randomBytes } from 'node:crypto';
import type { CallToolResult } from '@modelcontextprotocol/server';

/**
 * The five plan recovery hints (ADR-003 §1, board decision 1), by reason.
 *
 * @since v2.0 (Phase 18)
 */
export type PlanHint = 'invalid' | 'pending' | 'expired' | 'not_in_plan' | 'over_limits';

/** @since v2.0 (Phase 18) */
export const PLAN_HINT_TEXTS: Readonly<Record<PlanHint, string>> = Object.freeze({
  invalid: 'Refused: plan_handle is not valid for this caller. Call declare_intent to get a new plan.',
  pending: 'Refused: this plan is still waiting for approval.',
  expired: 'Refused: this plan has expired. Call declare_intent to get a new plan.',
  not_in_plan: 'Refused: this tool or target is not in the plan. Call declare_intent with a plan that includes it.',
  over_limits: 'Refused: this call would exceed the plan limits.',
});

/** The `PLAN_REQUIRED` text, fixed by `16-THRESHOLDS.md` §1.2. */
export const PLAN_REQUIRED_TEXT =
  'PLAN_REQUIRED: This tool needs an approved plan before it can run. Call declare_intent with your goal, the tools you will use, and your limits. Then call this tool again and pass the returned plan_handle in the plan_handle argument.';

/** The generic refusal: rulebook, engine, argument and admission refusals all read the same. */
export const GENERIC_REFUSAL_TEXT = 'Refused.';

/**
 * The clock alarm's refusal (D-18-51): a plan-gated call or `declare_intent`
 * while the system clock is more than 5 s behind the gate's time. Temporary:
 * the same call works once the clock catches up. It names no rule, cap,
 * plan or step size.
 */
export const CLOCK_UNAVAILABLE_TEXT = "CLOCK_UNAVAILABLE: The server's clock is being checked. Try this call again later.";

/** Random bytes per decision ID: 128 bits. */
const DECISION_ID_BYTES = 16;
/** Random bytes drawn at once for decision IDs (P1-4): 256 IDs per draw. */
const DECISION_ID_POOL_BYTES = 256 * DECISION_ID_BYTES;
/** The current draw and the offset of its next unused ID; each 16 bytes are used once. */
let idPool: Buffer = Buffer.alloc(0);
let idOffset = 0;

/**
 * A fresh random decision ID (128 bits), one per call. Never derived from the
 * caller, the plan or the request. The bits come from `crypto.randomBytes`,
 * drawn 256 IDs at a time (P1-4); each ID takes its own 16 bytes of a draw,
 * never used again, and a used-up draw is replaced by a new one.
 *
 * @since v2.0 (Phase 18)
 */
export function newDecisionId(): string {
  if (idOffset + DECISION_ID_BYTES > idPool.length) {
    idPool = randomBytes(DECISION_ID_POOL_BYTES);
    idOffset = 0;
  }
  const id = `dec_${idPool.toString('base64url', idOffset, idOffset + DECISION_ID_BYTES)}`;
  idOffset += DECISION_ID_BYTES;
  return id;
}

function refusal(text: string, decisionId: string): CallToolResult {
  return { content: [{ type: 'text', text: `${text} (decision ${decisionId})` }], isError: true };
}

/** @since v2.0 (Phase 18) */
export function genericRefusal(decisionId: string): CallToolResult {
  return refusal(GENERIC_REFUSAL_TEXT, decisionId);
}

/** @since v2.0 (Phase 18) */
export function planRequired(decisionId: string): CallToolResult {
  return refusal(PLAN_REQUIRED_TEXT, decisionId);
}

/** @since v2.0 (Phase 18) */
export function planHint(hint: PlanHint, decisionId: string): CallToolResult {
  return refusal(PLAN_HINT_TEXTS[hint], decisionId);
}

/** @since v2.0 (Phase 18) */
export function clockUnavailable(decisionId: string): CallToolResult {
  return refusal(CLOCK_UNAVAILABLE_TEXT, decisionId);
}
