/**
 * How MCPack's own tests enforce (21A-09a; contracts draft §1.10). `config.mode` is gone: a deployment enforces when
 * it gives `config.enforce`, and the separate-OS-user check must pass. The checks no plan has built yet fail closed,
 * so a test passes the internal seam `enforceIo.unbuiltChecksPass` through `assemble`'s own input, the way it passes
 * `journalIo` and `evidenceIo`. No public option, environment variable or flag does this, and none may be added.
 */
import type { EnforceIo } from '../../src/enforce/io.js';
import { assemble } from '../../src/serve.js';
import type { EnforceConfig, MCPackConfig } from '../../src/types.js';

/** The seam every enforcing test passes. */
export const ENFORCE_IO: EnforceIo = Object.freeze({
  unbuiltChecksPass: true,
  // 21A-12a's healthy answer for `owner` and `mode`: on Linux outside WSL, as user 0, every path a directory of that
  // user's with mode 0700 and nothing in it, so both sets pass. 21A-15 replaces it with its degrade helper.
  pathFacts: Object.freeze({ platform: 'linux', wsl: false, uid: 0 }),
  lstat: () => Object.freeze({ type: 'directory', uid: 0, mode: 0o40700 }),
  readdir: () => Object.freeze([]),
});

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
