/**
 * How MCPack's own tests enforce (21A-09a; contracts draft §1.10). `config.mode` is gone: a deployment enforces when
 * it gives `config.enforce`, and the separate-OS-user check must pass. The checks no plan has built yet fail closed,
 * so a test passes the internal seam `enforceIo.unbuiltChecksPass` through `assemble`'s own input, the way it passes
 * `journalIo` and `evidenceIo`; the built checks read the seam's healthy answers (21A-11, 21A-12a, 21A-13a, 21A-14).
 * No public option, environment variable or flag does this, and none may be added. `developer_approver` reads the
 * configuration, not the seam: an enforcing test never sets `config.developerApprover` (B-21A-4).
 */
import { chmodSync } from 'node:fs';
import type { EnforceIo, EnforceUser, EnforceUserRead } from '../../src/enforce/io.js';
import { assemble } from '../../src/serve.js';
import type { EnforceConfig, MCPackConfig } from '../../src/types.js';

/**
 * The fixture accounts (contracts draft §1.11's names): the gate's user, the agent and an administrator in
 * `mcpack-admins` and `mcpack-wheel`, plus root and `ops`, the user a test runs the reader as. IDs are fixtures, never
 * this machine's.
 */
export const FIXTURE_USERS: readonly EnforceUser[] = Object.freeze([
  { name: 'root', uid: 0, groups: [{ gid: 0, name: 'root' }] },
  { name: 'mcpack-gate', uid: 1990, groups: [{ gid: 1990, name: 'mcpack-gate' }] },
  { name: 'mcpack-agent', uid: 1991, groups: [{ gid: 1991, name: 'mcpack-agent' }] },
  {
    name: 'mcpack-admin',
    uid: 1992,
    groups: [
      { gid: 1992, name: 'mcpack-admin' },
      { gid: 1993, name: 'mcpack-admins' },
      { gid: 1994, name: 'mcpack-wheel' },
    ],
  },
  { name: 'ops', uid: 1000, groups: [{ gid: 1000, name: 'ops' }] },
]);

/** `lookupUser` over {@link FIXTURE_USERS}, by name or by ID, as `id <user>` answers. */
export function fixtureLookup(user: string): EnforceUserRead {
  return FIXTURE_USERS.find((account) => account.name === user || String(account.uid) === user) ?? 'missing';
}

/**
 * The seam's healthy answers, as JavaScript source: the multi-process children (`copy-runner.ts`,
 * `journal-process.ts`) run plain Node over `dist/`, so they embed this very text, and {@link HEALTHY_IO} evaluates it.
 * One answer for each built check, so no copy, watch or enforce, reads this machine's accounts, processes, policy files
 * or paths. Three parts, one per plan, each with its own subject:
 * - 21A-11's account reads (`root`, `privileges`, `ancestor_user`, `wsl`): a Linux machine with no WSL mark; a gate user,
 *   ID 1001 in group `mcpack-gate` only, with no capability; the gate's parent is PID 1, so it has no ancestor to judge.
 * - 21A-14's `sudo` reads (plan check M3): no `sudoers`, `doas.conf` or `nsswitch.conf` (absent, so the check passes),
 *   the fixture accounts ({@link FIXTURE_USERS}), and the gate running as `mcpack-gate`.
 * - 21A-12a's path reads (`owner`, `mode`): on Linux outside WSL, as user 0, every path a directory of that user's with
 *   mode 0700 and nothing in it, so both sets pass. 21A-15 replaces it with its degrade helper.
 * - 21A-13a's `launcher` reads: the process started exactly as {@link enforceFixture}'s launcher says (its working
 *   directory, `/usr/bin/node` and the script with no Node option, `PATH` and `HOME` only), the script a regular file.
 */
export const HEALTHY_IO_SOURCE = String.raw`({
  platform: 'linux',
  userIds: () => ({ real: 1001, effective: 1001 }),
  groupIds: () => ({ real: 1001, effective: 1001, supplementary: [1001] }),
  groupNames: () => 'mcpack-gate\n',
  parentPid: () => 1,
  processStatus: (pid) => (pid === 'self'
    ? 'Name:\tnode\nPPid:\t1\nUid:\t1001\t1001\t1001\t1001\nGid:\t1001\t1001\t1001\t1001\nCapInh:\t0000000000000000\nCapPrm:\t0000000000000000\nCapEff:\t0000000000000000\nCapBnd:\t000001ffffffffff\nCapAmb:\t0000000000000000\n'
    : 'vanished'),
  kernelText: (path) => (path === '/proc/version' ? 'Linux version 6.1.0-test (builder@test) #1 SMP\n' : '6.1.0-test\n'),
  binfmtEntries: () => ['register', 'status'],
  runWsl: () => 'missing',
  readTextFile: () => 'missing',
  listDirectory: () => 'missing',
  lookupUser: ((users) => (user) => users.find((account) => account.name === user || String(account.uid) === user) ?? 'missing')(${JSON.stringify(FIXTURE_USERS)}),
  processUser: () => ({ name: 'mcpack-gate', uid: 1990 }),
  pathFacts: { platform: 'linux', wsl: false, uid: 0 },
  lstat: () => ({ type: 'directory', uid: 0, mode: 0o40700 }),
  readdir: () => [],
  launch: () => ({
    cwd: '/opt/mcpack-test',
    execPath: '/usr/bin/node',
    execArgv: [],
    argv: ['/usr/bin/node', '/opt/mcpack-test/server.js'],
    env: { PATH: '/usr/bin:/bin', HOME: '/var/lib/mcpack-test' },
  }),
  scriptIsFile: (path) => path === '/opt/mcpack-test/server.js',
})`;

/** {@link HEALTHY_IO_SOURCE} with the checks no plan has built yet passing (`unbuiltChecksPass`): what an enforcing child embeds. */
export const ENFORCE_IO_SOURCE = `({ ...${HEALTHY_IO_SOURCE}, unbuiltChecksPass: true })`;

/**
 * The healthy answers for all ten built checks ({@link HEALTHY_IO_SOURCE}, evaluated); the stub (`upstream`) still fails closed.
 * What a watch copy, and a test of a check's report, uses.
 */
export const HEALTHY_IO: EnforceIo = Object.freeze(new Function(`return ${HEALTHY_IO_SOURCE};`)() as EnforceIo);

/** The path checks' part of {@link HEALTHY_IO} alone (21A-12a), for a test that sets the other reads itself. */
export const HEALTHY_PATHS = Object.freeze({
  pathFacts: Object.freeze({ platform: 'linux', wsl: false, uid: 0 }),
  lstat: () => Object.freeze({ type: 'directory', uid: 0, mode: 0o40700 }),
  readdir: () => Object.freeze([]),
} satisfies EnforceIo);

/** The seam every enforcing test passes ({@link ENFORCE_IO_SOURCE}, evaluated): the healthy reads, and the stubs passing. */
export const ENFORCE_IO: EnforceIo = Object.freeze({ ...HEALTHY_IO, unbuiltChecksPass: true });

/** A valid `config.enforce`: the launcher block with absolute fixtures and the five declaration statements `true`. */
export function enforceFixture(): EnforceConfig {
  return {
    launcher: {
      wrapper: '/opt/mcpack-test/launch',
      cwd: '/opt/mcpack-test',
      command: ['/usr/bin/node', '/opt/mcpack-test/server.js'],
      env: { PATH: '/usr/bin:/bin', HOME: '/var/lib/mcpack-test' },
    },
    declaration: {
      noAgentRunsAsGateUser: true,
      agentCannotBecomeGateUser: true,
      startedOnlyThroughLauncher: true,
      toolsCannotActAsGateUser: true,
      approvalsFromElsewhere: true,
    },
  };
}

/**
 * The configuration with a valid `config.enforce` (kept when the test gave its own), and `assemble`'s input with
 * the seam: `assemble(...enforcing(config, input))`.
 */
export function enforcing<C extends object, I extends object = object>(
  config: C,
  input?: I,
): [C & { enforce: EnforceConfig }, I & { enforceIo: EnforceIo }] {
  const given = (config as { enforce?: EnforceConfig }).enforce;
  // 21A-12b: an enforcing start reads the manifest with `O_NOFOLLOW` and `fstat` (private, this user's), which the walk's
  // seam doesn't fake: a test's manifest file is made private here. A test of that check enforces without this helper.
  const file = (config as { manifest?: { file?: unknown } }).manifest?.file;
  if (typeof file === 'string') {
    try {
      chmodSync(file, 0o600);
    } catch {
      // A file that doesn't exist is the start's to refuse.
    }
  }
  return [
    { ...config, enforce: given ?? enforceFixture() },
    // A test of a check's own refusals gives its seam (21A-12b); the rest enforce through the healthy one.
    { ...(input ?? ({} as I)), enforceIo: (input as { enforceIo?: EnforceIo } | undefined)?.enforceIo ?? ENFORCE_IO },
  ];
}

/** `assemble` in enforce mode through the seam (the migration of the tests that enforced before `config.mode` went). */
export function assembleEnforcing(config: MCPackConfig, input: Parameters<typeof assemble>[1]): ReturnType<typeof assemble> {
  const [enforced, withSeam] = enforcing(config, input);
  return assemble(enforced, withSeam);
}
