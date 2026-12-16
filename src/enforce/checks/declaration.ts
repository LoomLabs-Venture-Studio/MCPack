/**
 * The `declaration` check (21A-11; contracts draft §1.2, §1.4 row `declaration`, §1.6; plan check M8). What the
 * separate-OS-user check can't see, the operator states in `config.enforce.declaration`; every required statement must
 * be exactly `true`. `declared` and `unreadable` results of other checks never refuse on their own: this check, which
 * must pass, covers them. It reads the configuration only, never the test seam.
 *
 * What each statement commits the operator to (draft §1.2; recorded here for docs/enforce-mode.md, 21A-27c):
 * - `noAgentRunsAsGateUser`: no agent with a shell, nor code an agent controls, runs as the gate's user (covers
 *   `ancestor_user`'s `unreadable`, and a gate reparented to PID 1 or in a PID namespace);
 * - `agentCannotBecomeGateUser`: no account an agent runs as can become the gate's user or root: no grant beyond the
 *   launcher with no arguments, no administrator or container-runtime group, and on WSL no Windows account an agent
 *   uses (covers `sudo`'s `unreadable` and `declared`, and a WSL kernel that hides its marks);
 * - `startedOnlyThroughLauncher`: the gate is started only through `config.enforce.launcher`;
 * - `toolsCannotActAsGateUser` (N5): no tool the gate serves lets an agent read or change the gate's files, or run
 *   code, as the gate's user (a proxy upstream and a build-mode handler run as that user);
 * - `approvalsFromElsewhere`: approvals come from another device, or an account no agent uses.
 * `windowsSideTrusted` isn't required here: WSL requires it, and the `wsl` check judges it there (`declared`).
 *
 * @since v2.0 (Phase 21)
 */
import type { EnforceCheckInput, EnforceCheckResult } from '../check.js';
import { DECLARATION_NAMES } from '../config.js';
import type { DeclarationName } from '../config.js';

/** The statements every enforce start needs `true`: all of §1.2's but the WSL-only `windowsSideTrusted`. */
export const REQUIRED_STATEMENTS: readonly DeclarationName[] = Object.freeze(DECLARATION_NAMES.filter((name) => name !== 'windowsSideTrusted'));

/** §1.6's `<detail>` texts for `declaration`. */
export const DECLARATION_DETAIL = Object.freeze({
  notGiven: "config.enforce isn't given",
  notTrue: 'not every statement of config.enforce.declaration is true',
});

/** The `declaration` check: `config.enforce` given, and each required statement exactly `true`. */
export function declarationCheck(input: EnforceCheckInput): EnforceCheckResult {
  if (input.enforce === undefined) return Object.freeze({ id: 'declaration', status: 'fail', detail: DECLARATION_DETAIL.notGiven });
  const statements = input.enforce.declaration;
  if (statements === undefined || REQUIRED_STATEMENTS.some((name) => statements[name] !== true)) {
    return Object.freeze({ id: 'declaration', status: 'fail', detail: DECLARATION_DETAIL.notTrue });
  }
  return Object.freeze({ id: 'declaration', status: 'pass', detail: '' });
}
