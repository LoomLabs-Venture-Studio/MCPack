/**
 * The separate-OS-user check's entry point (21A-09a; contracts draft §1.1, §1.4). One result per check ID, in the
 * order of evaluation. Until each check's own plan lands its entry here is a stub that fails closed.
 *
 * @since v2.0 (Phase 21)
 */
import { checkSudo } from './checks/sudo.js';
import type { EnforceSnapshot } from './config.js';
import { SYSTEM_READS } from './io.js';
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

/** What a check reads: the configuration's own fields as startup normalised them, and the subject it judges. */
export interface EnforceCheckInput {
  readonly enforce: EnforceSnapshot | undefined;
  /**
   * The gate's user by name or ID, for `mcpack enforce check --gate-user` run as another user; undefined: the user
   * running the gate (plan check m2).
   */
  readonly gateUser?: string;
  /** Read the policy files under this directory instead of `/` (`--policy-root`). */
  readonly policyRoot?: string;
}

/** The registry's stub: fails closed, unless the seam says unbuilt checks pass (tests only). */
function stub(id: EnforceCheckId, io: EnforceIo): EnforceCheckResult {
  return io.unbuiltChecksPass === true
    ? Object.freeze({ id, status: 'pass', detail: 'not built; passed by the test seam' })
    : Object.freeze({ id, status: 'fail', detail: 'not built' });
}

/** `sudo` (21A-14): the grants in `sudoers`, its includes and `doas.conf`, for the gate's user. */
function sudo(input: EnforceCheckInput, io: EnforceIo): EnforceCheckResult {
  const judged = checkSudo(
    {
      launcher: input.enforce?.launcher.wrapper,
      ...(input.gateUser === undefined ? {} : { gateUser: input.gateUser }),
      ...(input.policyRoot === undefined ? {} : { policyRoot: input.policyRoot }),
    },
    {
      readTextFile: io.readTextFile ?? SYSTEM_READS.readTextFile,
      listDirectory: io.listDirectory ?? SYSTEM_READS.listDirectory,
      lookupUser: io.lookupUser ?? SYSTEM_READS.lookupUser,
      processUser: io.processUser ?? SYSTEM_READS.processUser,
    },
  );
  return Object.freeze({ id: 'sudo', status: judged.status, detail: judged.detail });
}

/**
 * Run every check, in order. Synchronous: each check's reads are synchronous.
 *
 * @since v2.0 (Phase 21)
 */
export function runEnforceCheck(input: EnforceCheckInput, io: EnforceIo = {}): readonly EnforceCheckResult[] {
  return Object.freeze(CHECK_IDS.map((id) => (id === 'sudo' ? sudo(input, io) : stub(id, io))));
}

/** The interim refusal (21A-10 gives it its final text and report). */
export function enforceRefusal(results: readonly EnforceCheckResult[]): string | undefined {
  const failed = results.filter((result) => result.status === 'fail').map((result) => result.id);
  return failed.length === 0 ? undefined : `MCPack: the separate-OS-user check failed: ${failed.join(', ')}.`;
}
