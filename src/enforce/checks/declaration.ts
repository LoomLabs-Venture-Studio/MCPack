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
 * - `approvalsFromElsewhere`: approvals come from another device, or an account no agent uses;
 * - `noSecretReadableFromDisk`: no key or credential of the gate can be read from a disk, or an image, a snapshot or a
 *   backup of one (covers `secrets`' `declared`, and what that check doesn't see).
 * - `stdioServersTrustedAsGate` (21D), required only when MCPack starts a tool server itself: the operator trusts each
 *   like MCPack itself. It runs as the gate's user, and no setting of MCPack's keeps it from the keys, the journal or
 *   the gate's memory. Without such a server it may be given, and says nothing.
 * `windowsSideTrusted` isn't required here: WSL requires it, and the `wsl` check judges it there (`declared`).
 *
 * @since v2.0 (Phase 21)
 */
import type { EnforceCheckInput, EnforceCheckResult } from '../check.js';
import { DECLARATION_NAMES, stdioServers } from '../config.js';
import type { DeclarationName } from '../config.js';

/** The statements every enforce start needs `true`: all but `stdioServersTrustedAsGate` and the WSL-only `windowsSideTrusted`. */
export const REQUIRED_STATEMENTS: readonly DeclarationName[] = Object.freeze(
  DECLARATION_NAMES.filter((name) => name !== 'stdioServersTrustedAsGate' && name !== 'windowsSideTrusted'),
);

/** §1.6's `<detail>` texts for `declaration`. */
export const DECLARATION_DETAIL = Object.freeze({
  notGiven: "config.enforce isn't given",
  notTrue: 'not every statement of config.enforce.declaration is true',
  secretsOnDisk: "config.enforce.declaration.noSecretReadableFromDisk isn't true: say that no key or credential of this gate can be read from a disk",
});

/** The detail when the gate would start `servers` (by ID) and the operator didn't confirm it: what it means, and the two ways out (21D). */
export function notConfirmedDetail(servers: readonly string[]): string {
  const one = servers.length === 1;
  return (
    `config.enforce.declaration.stdioServersTrustedAsGate isn't true, and MCPack would start tool server${one ? '' : 's'} ` +
    `${servers.map((id) => JSON.stringify(id)).join(', ')} as the gate's own user: ${one ? 'it' : 'each'} could read every key and credential, approve calls and change the record. ` +
    `Give the server's HTTPS address instead, run it under its own user, or set the statement if you trust it like MCPack itself`
  );
}

/**
 * The `declaration` check: `config.enforce` given, each required statement exactly `true`, and
 * `stdioServersTrustedAsGate` too when the gate starts a tool server itself.
 */
export function declarationCheck(input: EnforceCheckInput): EnforceCheckResult {
  if (input.enforce === undefined) return Object.freeze({ id: 'declaration', status: 'fail', detail: DECLARATION_DETAIL.notGiven });
  const statements = input.enforce.declaration;
  const confirmed = statements?.stdioServersTrustedAsGate;
  const servers = stdioServers(input.config) ?? [];
  const unconfirmed = servers.length > 0 && confirmed !== true;
  const problems: string[] = [];
  const missing = REQUIRED_STATEMENTS.filter((name) => statements?.[name] !== true);
  // The statement about keys at rest has its own text: a configuration from before it misses only that one.
  if (missing.some((name) => name !== 'noSecretReadableFromDisk') || (confirmed === false && !unconfirmed)) problems.push(DECLARATION_DETAIL.notTrue);
  if (missing.includes('noSecretReadableFromDisk')) problems.push(DECLARATION_DETAIL.secretsOnDisk);
  if (unconfirmed) problems.push(notConfirmedDetail(servers));
  if (problems.length > 0) return Object.freeze({ id: 'declaration', status: 'fail', detail: problems.join('; ') });
  return Object.freeze({ id: 'declaration', status: 'pass', detail: '' });
}
