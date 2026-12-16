/**
 * How MCPack's own tests enforce (21A-09a; contracts draft §1.10). `config.mode` is gone: a deployment enforces when
 * it gives `config.enforce`, and the separate-OS-user check must pass. The checks no plan has built yet fail closed,
 * so a test passes the internal seam `enforceIo.unbuiltChecksPass` through `assemble`'s own input, the way it passes
 * `journalIo` and `evidenceIo`; the built checks read the seam's healthy answers (21A-11 on). No public option,
 * environment variable or flag does this, and none may be added. `developer_approver` reads the configuration, not
 * the seam: an enforcing test never sets `config.developerApprover` (B-21A-4).
 */
import type { EnforceIo } from '../../src/enforce/io.js';
import { assemble } from '../../src/serve.js';
import type { EnforceConfig, MCPackConfig } from '../../src/types.js';

/**
 * The seam every enforcing test passes, as JavaScript source: the multi-process children (`copy-runner.ts`,
 * `journal-process.ts`) run plain Node over `dist/`, so they embed this very text, and {@link ENFORCE_IO} evaluates it.
 * - The stubs pass (`unbuiltChecksPass`).
 * - 21A-11's account reads give the healthy answers: a Linux machine with no WSL mark; a gate user, ID 1001 in group
 *   `mcpack-gate` only, with no capability; the gate's parent is PID 1, so it has no ancestor to judge.
 */
export const ENFORCE_IO_SOURCE = String.raw`({
  unbuiltChecksPass: true,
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
})`;

/** The seam every enforcing test passes ({@link ENFORCE_IO_SOURCE}, evaluated). */
export const ENFORCE_IO: EnforceIo = Object.freeze(new Function(`return ${ENFORCE_IO_SOURCE};`)() as EnforceIo);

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
