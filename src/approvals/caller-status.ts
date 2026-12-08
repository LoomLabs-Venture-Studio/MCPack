/**
 * The optional caller-status hook (ADR-004 `CallerStatusCheck`, decision 1;
 * ADR-003 §5.4 check 3; board item 11; D-18-19).
 *
 * A held call runs on approval without a fresh caller token, so a deployment
 * can configure this hook to ask its identity system whether the caller is
 * still active and still entitled to the tool. The gate asks it about the
 * principal as verified when the hold was created (never the approver), with
 * the tool and the stored role, before it takes the caller's turn and outside
 * any store write, because the hook may wait on the network.
 *
 * It fails closed:
 * - `true`: the run goes on;
 * - `false`: final; the hold is refused with `caller_inactive`;
 * - a throw, an answer that is not a boolean, or no answer within the
 *   timeout (default 5 s; the hook's `signal` aborts then): the decision is
 *   refused with `caller_check_unavailable`, no grant is recorded, and the
 *   hold stays pending for a later approval.
 *
 * One answer is reused for up to 30 s across the compare-and-set retries of
 * the same decision on the same hold (ADR-003 §5.4); a new decision asks
 * again. Without a hook the check is skipped and the residual risk of ADR-003
 * §5.4's case table applies, bounded by the hold's expiry (H-11).
 *
 * @since v2.0 (Phase 18)
 */
import type { Principal } from '../contracts.js';

/**
 * ADR-004 `CallerStatusCheck`: whether the caller of a held call is still
 * active and entitled to `call.tool` under `call.role`. Called with the
 * principal as verified when the hold was created, outside any store write.
 *
 * @since v2.0 (Phase 18)
 */
export type CallerStatusCheck = (
  principal: Principal,
  call: { readonly tool: string; readonly role: string | undefined },
  signal: AbortSignal,
) => Promise<boolean>;

/** Default time the hook has to answer (ADR-004 decision 1). */
export const CALLER_STATUS_TIMEOUT_MS = 5_000;
/** How long one answer is reused across retries of one decision (ADR-003 §5.4). */
export const CALLER_STATUS_REUSE_MS = 30_000;

/** What the check said: go on, refuse for good, or refuse this decision only. */
export type CallerStatus = 'active' | 'inactive' | 'unavailable';

/**
 * One decision's view of the hook: `ask` calls it at most once per
 * {@link CALLER_STATUS_REUSE_MS} of gate time and reuses the answer for the
 * retries in between. `calls` counts the hook's calls (metrics, tests).
 *
 * @since v2.0 (Phase 18)
 */
export interface CallerStatusAsk {
  ask(principal: Principal, call: { readonly tool: string; readonly role: string | undefined }): Promise<CallerStatus>;
}

/**
 * Run the hook once, failing closed: a throw, a non-boolean answer or a
 * timeout is `unavailable`. Never throws.
 *
 * @since v2.0 (Phase 18)
 */
export async function askCallerStatus(
  check: CallerStatusCheck,
  principal: Principal,
  call: { readonly tool: string; readonly role: string | undefined },
  timeoutMs: number = CALLER_STATUS_TIMEOUT_MS,
): Promise<CallerStatus> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  try {
    const answer = Promise.resolve().then(() => check(principal, Object.freeze({ tool: call.tool, role: call.role }), controller.signal));
    answer.catch(() => undefined);
    const result = await Promise.race([answer, timeout]);
    if (result === 'timeout') {
      controller.abort();
      return 'unavailable';
    }
    if (result === true) return 'active';
    return result === false ? 'inactive' : 'unavailable';
  } catch {
    return 'unavailable';
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The hook for one decision, with its answer reused for up to 30 s of gate
 * time across that decision's retries. Without a hook every answer is
 * `active` (the check is skipped).
 *
 * @since v2.0 (Phase 18)
 */
export function callerStatusFor(
  check: CallerStatusCheck | undefined,
  now: () => number,
  options: { readonly timeoutMs?: number; readonly reuseMs?: number } = {},
): CallerStatusAsk {
  let answered: { readonly status: CallerStatus; readonly at: number } | undefined;
  const reuse = options.reuseMs ?? CALLER_STATUS_REUSE_MS;
  return {
    async ask(principal, call) {
      if (check === undefined) return 'active';
      if (answered !== undefined && now() - answered.at < reuse) return answered.status;
      const status = await askCallerStatus(check, principal, call, options.timeoutMs);
      answered = { status, at: now() };
      return status;
    },
  };
}
