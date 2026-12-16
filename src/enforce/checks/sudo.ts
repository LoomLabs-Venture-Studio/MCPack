/**
 * The `sudo` check (21A-14; contracts draft §1.4, the `sudo` row): whether another user can run something as the gate's
 * user through `sudo` or `doas`. Its subject (the gate's user and the launcher it may run) is an input, never the user
 * running the reader: `mcpack enforce check --gate-user` judges another user's grants (plan check m2).
 *
 * @since v2.0 (Phase 21)
 */
import { judgeSudo } from '../sudo/judge.js';
import type { SudoJudgement, SudoReads } from '../sudo/judge.js';

export interface SudoCheckSubject {
  /** `launcher.wrapper`, the one command a grant to the gate's user may name; undefined without `config.enforce`. */
  readonly launcher: string | undefined;
  /** The gate's user by name or ID; undefined: the user running the gate. */
  readonly gateUser?: string;
  /** Read the policy files under this directory instead of `/` (`--policy-root`). */
  readonly policyRoot?: string;
}

/**
 * Judge `sudoers`, its includes, `doas.conf` and `nsswitch.conf` for the subject.
 *
 * @since v2.0 (Phase 21)
 */
export function checkSudo(subject: SudoCheckSubject, reads: SudoReads): SudoJudgement {
  return judgeSudo(reads, {
    launcher: subject.launcher,
    ...(subject.gateUser === undefined ? {} : { gateUser: subject.gateUser }),
    ...(subject.policyRoot === undefined ? {} : { policyRoot: subject.policyRoot }),
  });
}
