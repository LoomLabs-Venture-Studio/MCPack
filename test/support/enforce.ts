/**
 * How MCPack's own tests enforce (21A-09a; contracts draft §1.10). `config.mode` is gone: a deployment enforces when
 * it gives `config.enforce`, and the separate-OS-user check must pass. The checks no plan has built yet fail closed,
 * so a test passes the internal seam `enforceIo.unbuiltChecksPass` through `assemble`'s own input, the way it passes
 * `journalIo` and `evidenceIo`, with healthy answers for the built checks' reads (21A-14: `sudo`). No public option,
 * environment variable or flag does this, and none may be added.
 */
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
 * Healthy answers for the seam's operating-system reads (plan check M3): no `sudoers`, `doas.conf` or `nsswitch.conf`
 * (absent, so the `sudo` check passes), the fixture accounts, and the gate running as `mcpack-gate`. A test never reads
 * this machine's policy files (§1.10).
 */
export const HEALTHY_IO = Object.freeze({
  readTextFile: () => 'missing',
  listDirectory: () => 'missing',
  lookupUser: fixtureLookup,
  processUser: () => ({ name: 'mcpack-gate', uid: 1990 }),
} satisfies EnforceIo);

/**
 * 21A-12a's healthy answer for `owner` and `mode`: on Linux outside WSL, as user 0, every path a directory of that
 * user's with mode 0700 and nothing in it, so both sets pass. 21A-15 replaces it with its degrade helper.
 */
export const HEALTHY_PATHS = Object.freeze({
  pathFacts: Object.freeze({ platform: 'linux', wsl: false, uid: 0 }),
  lstat: () => Object.freeze({ type: 'directory', uid: 0, mode: 0o40700 }),
  readdir: () => Object.freeze([]),
} satisfies EnforceIo);

/** The seam every enforcing test passes: the healthy reads, and the checks no plan has built yet passing. */
export const ENFORCE_IO: EnforceIo = Object.freeze({ unbuiltChecksPass: true, ...HEALTHY_IO, ...HEALTHY_PATHS });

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
  return [
    { ...config, enforce: given ?? enforceFixture() },
    { ...(input ?? ({} as I)), enforceIo: ENFORCE_IO },
  ];
}

/** `assemble` in enforce mode through the seam (the migration of the tests that enforced before `config.mode` went). */
export function assembleEnforcing(config: MCPackConfig, input: Parameters<typeof assemble>[1]): ReturnType<typeof assemble> {
  const [enforced, withSeam] = enforcing(config, input);
  return assemble(enforced, withSeam);
}
