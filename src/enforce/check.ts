/**
 * The separate-OS-user check's entry point (21A-09a; contracts draft §1.1, §1.4). One result per check ID, in the
 * order of evaluation. Until each check's own plan lands its entry here is a stub that fails closed.
 *
 * @since v2.0 (Phase 21)
 */
import { ancestorUserCheck } from './checks/ancestor-user.js';
import { declarationCheck } from './checks/declaration.js';
import { developerApproverCheck } from './checks/developer-approver.js';
import { privilegesCheck } from './checks/privileges.js';
import { rootCheck } from './checks/root.js';
import { wslCheck } from './checks/wsl.js';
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
  /** How many paths the check examined (set by `owner` and `mode`, 21A-12a); the report prints it after `pass`. */
  readonly paths?: number;
}

/** What a check reads: the configuration's own fields as startup normalised them. */
export interface EnforceCheckInput {
  readonly enforce: EnforceSnapshot | undefined;
  /** `config.developerApprover` as the snapshot holds it: set when it isn't undefined (21A-11, `developer_approver`). */
  readonly developerApprover: unknown;
}

/** One check: its result for the configuration and the seam. It never throws. */
type Check = (input: EnforceCheckInput, io: EnforceIo) => EnforceCheckResult;

/** The checks built so far, by ID; an ID not here is still a stub. */
const CHECKS: Partial<Record<EnforceCheckId, Check>> = {
  root: rootCheck,
  privileges: privilegesCheck,
  ancestor_user: ancestorUserCheck,
  wsl: wslCheck,
  developer_approver: developerApproverCheck,
  declaration: declarationCheck,
};

/** The registry's stub: fails closed, unless the seam says unbuilt checks pass (tests only). */
function stub(id: EnforceCheckId, io: EnforceIo): EnforceCheckResult {
  return io.unbuiltChecksPass === true
    ? Object.freeze({ id, status: 'pass', detail: 'not built; passed by the test seam' })
    : Object.freeze({ id, status: 'fail', detail: 'not built' });
}

/**
 * Run every check, in order. Synchronous: every read a check makes so far is.
 *
 * @since v2.0 (Phase 21)
 */
export function runEnforceCheck(input: EnforceCheckInput, io: EnforceIo = {}): readonly EnforceCheckResult[] {
  return Object.freeze(CHECK_IDS.map((id) => CHECKS[id]?.(input, io) ?? stub(id, io)));
}
