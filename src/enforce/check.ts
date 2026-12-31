/**
 * The separate-OS-user check's entry point (21A-09a; contracts draft §1.1, §1.4). One result per check ID, in the
 * order of evaluation. Every check is built; the registry below holds no placeholder (21A-15).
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
import { secretsCheck } from './checks/secrets.js';
import { checkSudo } from './checks/sudo.js';
import { upstreamResult } from './checks/upstream.js';
import { wslCheck } from './checks/wsl.js';
import type { EnforceSnapshot } from './config.js';
import { SYSTEM_READS } from './io.js';
import type { EnforceIo } from './io.js';
import { upstreamLaunch } from './paths.js';
import type { PathSubject, TrustedPath } from './walk.js';

/** The check IDs, in §1.4's order: the order of evaluation and of `enforcement.failed`. */
export const CHECK_IDS = [
  'root',
  'privileges',
  'ancestor_user',
  'owner',
  'mode',
  'secrets',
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
  /** Trusted code roots beyond the configuration's (`mcpack enforce check --upstream-code`, 21A-15). */
  readonly extraTrusted?: readonly TrustedPath[];
  /** Credential files beyond the configuration's (`mcpack enforce check --secret`): `owner`, `mode` and `secrets` judge each. */
  readonly extraSecrets?: readonly string[];
}

/** One check: its result for the configuration and the seam. It never throws. */
type Check = (input: EnforceCheckInput, io: EnforceIo) => EnforceCheckResult;

/** Every check, by ID. */
const CHECKS: Record<EnforceCheckId, Check> = {
  root: rootCheck,
  privileges: privilegesCheck,
  ancestor_user: ancestorUserCheck,
  wsl: wslCheck,
  developer_approver: developerApproverCheck,
  declaration: declarationCheck,
  owner: ownerCheck,
  mode: modeCheck,
  secrets: secretsCheck,
  launcher: launcherCheck,
  upstream,
  sudo,
};

/**
 * `upstream` (21A-13b): each proxy upstream's launch, from the judgment the walk of `owner` and `mode` shares
 * (`src/enforce/paths.ts`).
 */
function upstream(input: EnforceCheckInput, io: EnforceIo): EnforceCheckResult {
  return upstreamResult(upstreamLaunch(input, io));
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
 * Run the checks, in order: every one, or just the IDs given (`mcpack enforce check` runs seven). Synchronous: each
 * check's reads are synchronous.
 *
 * @since v2.0 (Phase 21)
 */
export function runEnforceCheck(
  input: EnforceCheckInput,
  io: EnforceIo = {},
  ids: readonly EnforceCheckId[] = CHECK_IDS,
): readonly EnforceCheckResult[] {
  return Object.freeze(CHECK_IDS.filter((id) => ids.includes(id)).map((id) => CHECKS[id](input, io)));
}
