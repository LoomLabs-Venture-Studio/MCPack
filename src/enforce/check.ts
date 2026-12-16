/**
 * The separate-OS-user check's entry point (21A-09a; contracts draft §1.1, §1.4). One result per check ID, in the
 * order of evaluation. Until each check's own plan lands its entry here is a stub that fails closed.
 *
 * @since v2.0 (Phase 21)
 */
import { ancestorUserCheck } from './checks/ancestor-user.js';
import { declarationCheck } from './checks/declaration.js';
import { developerApproverCheck } from './checks/developer-approver.js';
import { launcherCheck } from './checks/launcher.js';
import { modeCheck } from './checks/mode.js';
import { ownerCheck } from './checks/owner.js';
import { privilegesCheck } from './checks/privileges.js';
import { rootCheck } from './checks/root.js';
import { checkSudo } from './checks/sudo.js';
import { wslCheck } from './checks/wsl.js';
import type { EnforceSnapshot } from './config.js';
import { SYSTEM_READS } from './io.js';
import type { EnforceIo } from './io.js';
import type { PathSubject } from './walk.js';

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

/** What a check reads: the configuration's own fields as startup normalised them, and the subject it judges. */
export interface EnforceCheckInput {
  readonly enforce: EnforceSnapshot | undefined;
  /** `config.developerApprover` as the snapshot holds it: set when it isn't undefined (21A-11, `developer_approver`). */
  readonly developerApprover: unknown;
  /** The configuration snapshot the sets of paths are built from (21A-12a, `owner` and `mode`); undefined: `config.enforce`'s only. */
  readonly config?: object;
  /** Whose the private set must be (21A-12a): the gate's own user when undefined; `--gate-user`'s from 21A-15. */
  readonly subject?: PathSubject;
  /**
   * The gate's user by name or ID, for `mcpack enforce check --gate-user` run as another user; undefined: the user
   * running the gate (plan check m2).
   */
  readonly gateUser?: string;
  /** Read the policy files under this directory instead of `/` (`--policy-root`). */
  readonly policyRoot?: string;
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
  owner: ownerCheck,
  mode: modeCheck,
  launcher: launcherCheck,
  sudo,
};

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
  return Object.freeze(CHECK_IDS.map((id) => CHECKS[id]?.(input, io) ?? stub(id, io)));
}
