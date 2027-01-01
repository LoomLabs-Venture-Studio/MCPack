/**
 * How MCPack's own tests enforce (21A-09a; contracts draft §1.10). `config.mode` is gone: a deployment enforces when
 * it gives `config.enforce`, and the separate-OS-user check must pass. A test passes the internal seam `enforceIo`
 * through `assemble`'s own input, the way it passes `journalIo` and `evidenceIo`, and every one of the twelve checks
 * reads the seam's healthy answers ({@link HEALTHY_IO}: 21A-11, 21A-12a, 21A-13a, 21A-13b, 21A-14). There is no
 * shortcut that makes a check pass (21A-15 deleted the old one); a test of one check's failure degrades one
 * read ({@link degrade}).
 * No public option, environment variable or flag does this, and none may be added. `developer_approver` reads the
 * configuration, not the seam: an enforcing test never sets `config.developerApprover` (B-21A-4).
 */
import { chmodSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EnforceCheckId } from '../../src/enforce/check.js';
import type { EnforceIo, EnforceUser, EnforceUserRead } from '../../src/enforce/io.js';
import { assemble } from '../../src/serve.js';
import type { EnforceConfig, MCPackConfig } from '../../src/types.js';
import { inMemory } from './memory-keys.js';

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
 *   mode 0700 and nothing in it, so both sets pass ({@link degrade} breaks one). 21A-13b: a path ending
 *   `.js`, `.mjs` or `.cjs`, or `/bin/node`, is a regular file of that user's (mode 0700), so a proxy upstream's Node and
 *   entry point are files; and a command's first bytes are an ELF header. A path ending `.pem` (an HTTP upstream's
 *   CA file) is one too, and so are the names the tests give keys and credentials: ending `.json`, `token` or `secret`,
 *   or `f<n>` and `file-<n>`.
 * - 21A-13a's `launcher` reads: the process started exactly as {@link enforceFixture}'s launcher says (its working
 *   directory, `/usr/bin/node` and the script with no Node option, `PATH` and `HOME` only), the script a regular file.
 * - 21A-13b's `upstream` read: a command's first bytes, an ELF header. A proxy test's upstream (`process.execPath` and
 *   a fixture in {@link PROXY_FIXTURES}) is the Node form, so it passes on the path answers above.
 * - The `secrets` check's read, and the readers' second look: every path and every open file is on `tmpfs`.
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
  lstat: (path) => (/(?:\.m?js|\.cjs|\.pem|\.json|\/bin\/node|token|secret|\/f(?:ile-)?\d+)$/.test(path) ? { type: 'file', uid: 0, mode: 0o100700 } : { type: 'directory', uid: 0, mode: 0o40700 }),
  readdir: () => [],
  commandHeader: () => new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]),
  fileSystem: () => 0x01021994,
  launch: () => ({
    cwd: '/opt/mcpack-test',
    execPath: '/usr/bin/node',
    execArgv: [],
    argv: ['/usr/bin/node', '/opt/mcpack-test/server.js'],
    env: { PATH: '/usr/bin:/bin', HOME: '/var/lib/mcpack-test' },
  }),
  scriptIsFile: (path) => path === '/opt/mcpack-test/server.js',
})`;

/**
 * The healthy answers for all twelve checks ({@link HEALTHY_IO_SOURCE}, evaluated): what every enforcing test, a watch
 * copy and a test of a check's report read. An enforcing child embeds {@link HEALTHY_IO_SOURCE} itself.
 */
export const HEALTHY_IO: EnforceIo = Object.freeze(new Function(`return ${HEALTHY_IO_SOURCE};`)() as EnforceIo);

/**
 * One degraded read for each check the seam can fail (21A-15): `degrade(FAILING_READS.root)` is the healthy machine with
 * only the user IDs unreadable. Each makes its own check fail and no other. `upstream`, `developer_approver` and
 * `declaration` judge the configuration, not a read, so a test degrades those with the configuration ({@link degraded});
 * so it does `secrets`, which has a file system to ask about only when the configuration names a file.
 */
export const FAILING_READS = Object.freeze({
  root: { userIds: () => 'unreadable' },
  privileges: { groupNames: () => 'unreadable' },
  // The gate's parent is a process of the gate's own user (ID 1001 in the healthy answers).
  ancestor_user: {
    parentPid: () => 4242,
    processStatus: (pid: number | 'self') =>
      pid === 4242
        ? 'Name:\tshell\nPPid:\t1\nUid:\t1001\t1001\t1001\t1001\n'
        : (HEALTHY_IO.processStatus!(pid) as string),
  },
  // Another user's file: `owner` fails, the mode is still private.
  owner: { lstat: () => ({ type: 'directory', uid: 1500, mode: 0o40700 }) },
  // Everyone can write: `mode` fails, the owner is still root.
  mode: { lstat: () => ({ type: 'directory', uid: 0, mode: 0o40777 }) },
  // The process was started elsewhere than the launcher says.
  launcher: { launch: () => ({ ...HEALTHY_IO.launch!(), cwd: '/somewhere/else' }) },
  // A grant that lets the agent run the launcher's user's programs.
  sudo: { readTextFile: (path: string) => (path === '/etc/sudoers' ? { text: 'mcpack-agent ALL=(mcpack-gate) NOPASSWD: ALL\n' } : 'missing') },
  wsl: { runWsl: () => 'present' },
} satisfies Partial<Record<EnforceCheckId, Partial<EnforceIo>>>);

/** The healthy seam with `reads` degraded (see {@link FAILING_READS}). */
export const degraded = (id: keyof typeof FAILING_READS): EnforceIo => degrade(FAILING_READS[id] as Partial<EnforceIo>);

/** The path checks' part of {@link HEALTHY_IO} alone (21A-12a), for a test that sets the other reads itself. */
export const HEALTHY_PATHS = Object.freeze({
  pathFacts: Object.freeze({ platform: 'linux', wsl: false, uid: 0 }),
  lstat: HEALTHY_IO.lstat!,
  readdir: () => Object.freeze([]),
} satisfies EnforceIo);

/**
 * The healthy seam with some reads answering otherwise (21A-15): `degrade({ userIds: () => 'unreadable' })` is a machine
 * where only the user IDs can't be read, so `root` fails and nothing else changes. A test passes the reads one check
 * needs to fail; every other read stays healthy.
 */
export function degrade(reads: Partial<EnforceIo>): EnforceIo {
  return Object.freeze({ ...HEALTHY_IO, ...reads });
}

/**
 * Where the proxy tests' upstreams live (`test/support/proxy-upstream.mjs` and the rest): {@link enforceFixture}'s
 * `upstreamCode`, so an enforcing proxy test's upstream (`process.execPath` and a fixture here) passes `upstream`.
 */
export const PROXY_FIXTURES = dirname(fileURLToPath(import.meta.url));

/**
 * A valid `config.enforce`: the launcher block with absolute fixtures, `upstreamCode` naming the proxy fixtures'
 * directory (21A-13b; judged only in a proxy deployment), and the declaration statements `true`: the six, and 21D's
 * confirmation of a tool server the gate starts itself (needed only in a proxy deployment with one).
 */
export function enforceFixture(): EnforceConfig {
  return {
    launcher: {
      wrapper: '/opt/mcpack-test/launch',
      cwd: '/opt/mcpack-test',
      command: ['/usr/bin/node', '/opt/mcpack-test/server.js'],
      env: { PATH: '/usr/bin:/bin', HOME: '/var/lib/mcpack-test' },
    },
    upstreamCode: [PROXY_FIXTURES],
    declaration: {
      noAgentRunsAsGateUser: true,
      agentCannotBecomeGateUser: true,
      startedOnlyThroughLauncher: true,
      toolsCannotActAsGateUser: true,
      approvalsFromElsewhere: true,
      noSecretReadableFromDisk: true,
      stdioServersTrustedAsGate: true,
    },
  };
}

/**
 * The configuration with a valid `config.enforce` (kept when the test gave its own), and `assemble`'s input with
 * the seam: `assemble(...enforcing(config, input))`. Key fields in `config.keys` are given through the tests' own
 * provider ({@link inMemory}); a test about the fields themselves gives them to `assemble` without this helper.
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
    {
      ...config,
      ...('keys' in config ? { keys: inMemory(config.keys) } : {}),
      enforce: given ?? enforceFixture(),
    },
    // A test of a check's own refusals gives its seam (21A-12b); the rest enforce through the healthy one.
    { ...(input ?? ({} as I)), enforceIo: (input as { enforceIo?: EnforceIo } | undefined)?.enforceIo ?? HEALTHY_IO },
  ];
}

/** `assemble` in enforce mode through the seam (the migration of the tests that enforced before `config.mode` went). */
export function assembleEnforcing(config: MCPackConfig, input: Parameters<typeof assemble>[1]): ReturnType<typeof assemble> {
  const [enforced, withSeam] = enforcing(config, input);
  return assemble(enforced, withSeam);
}
