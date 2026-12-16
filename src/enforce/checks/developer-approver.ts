/**
 * The `developer_approver` check (21A-11; contracts draft §1.4 row `developer_approver`, §1.6, §1.9; TM-64; Q3:
 * "the developer approver means watch mode"; B-21A-4). The developer approver is a token file the gate's own user
 * reads, a same-user convenience: set, it fails, so an enforce start is refused and a watch copy's report says why
 * enforce isn't available. It reads the configuration only, never the test seam.
 *
 * @since v2.0 (Phase 21)
 */
import type { EnforceCheckInput, EnforceCheckResult } from '../check.js';

/** §1.6's `<detail>` for `developer_approver`. */
export const DEVELOPER_APPROVER_DETAIL = 'config.developerApprover is set; the developer approver is a same-user convenience';

/** The `developer_approver` check: `config.developerApprover` set (any value but undefined) fails. */
export function developerApproverCheck(input: EnforceCheckInput): EnforceCheckResult {
  return input.developerApprover === undefined
    ? Object.freeze({ id: 'developer_approver', status: 'pass', detail: '' })
    : Object.freeze({ id: 'developer_approver', status: 'fail', detail: DEVELOPER_APPROVER_DETAIL });
}
