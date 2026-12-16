/**
 * The separate-OS-user check's entry point (21A-09a; contracts draft §1.1, §1.4). One result per check ID, in the
 * order of evaluation. Until each check's own plan lands its entry here is a stub that fails closed.
 *
 * @since v2.0 (Phase 21)
 */
import type { EnforceSnapshot } from './config.js';
import type { EnforceIo } from './io.js';

/** The check IDs, in §1.4's order: the order of evaluation and of `enforcement.failed`. */
export const CHECK_IDS = [
  'root',
  'privileges',
  'ancestor_user',
  'owner',
  'mode',
  'launcher',
  'upstream',
  'sudo',
  'wsl',
  'developer_approver',
  'declaration',
] as const;
/** An open set: a reader ignores an ID it doesn't know (§0.2). */
export type EnforceCheckId = (typeof CHECK_IDS)[number];

/** §1.1's four statuses. */
export type EnforceCheckStatus = 'pass' | 'fail' | 'declared' | 'unreadable';

export interface EnforceCheckResult {
  readonly id: EnforceCheckId;
  readonly status: EnforceCheckStatus;
  readonly detail: string;
}

/** What a check reads: the configuration's own fields as startup normalised them. */
export interface EnforceCheckInput {
  readonly enforce: EnforceSnapshot | undefined;
}

/** The registry's stub: fails closed, unless the seam says unbuilt checks pass (tests only). */
function stub(id: EnforceCheckId, io: EnforceIo): EnforceCheckResult {
  return io.unbuiltChecksPass === true
    ? Object.freeze({ id, status: 'pass', detail: 'not built; passed by the test seam' })
    : Object.freeze({ id, status: 'fail', detail: 'not built' });
}

/**
 * Run every check, in order. Synchronous while every check is a stub; the real ones may make it asynchronous.
 *
 * @since v2.0 (Phase 21)
 */
export function runEnforceCheck(_input: EnforceCheckInput, io: EnforceIo = {}): readonly EnforceCheckResult[] {
  return Object.freeze(CHECK_IDS.map((id) => stub(id, io)));
}

/** The interim refusal (21A-10 gives it its final text and report). */
export function enforceRefusal(results: readonly EnforceCheckResult[]): string | undefined {
  const failed = results.filter((result) => result.status === 'fail').map((result) => result.id);
  return failed.length === 0 ? undefined : `MCPack: the separate-OS-user check failed: ${failed.join(', ')}.`;
}
