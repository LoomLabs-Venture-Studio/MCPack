/**
 * The running processes of a live test's servers, for a self-check that must find none left behind. It asks `ps`, so it
 * runs on Linux and macOS. Used by `rc21a-self-check.ts` and `rc21c-self-check.ts`.
 *
 * @since v2.0 (Phase 21)
 */
import { spawnSync } from 'node:child_process';

/** The pids of `test/harness/<test>-server.ts` and `<test>-upstream.mjs` processes, without the caller and its parent. */
export function serverPids(test: 'rc21a' | 'rc21c'): number[] {
  const listed = spawnSync('ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8' });
  // Never an empty list by mistake: a check for left processes that can't look must not pass.
  if (listed.status !== 0) throw new Error(`ps failed: ${listed.error?.message ?? listed.stderr}`);
  // Only Node and npm processes: a shell whose script mentions the files is not a server.
  const server = new RegExp(`^\\s*\\d+\\s+(\\S*\\/)?(node|npm|npx)\\b.*test\\/harness\\/${test}-(server\\.ts|upstream\\.mjs)( |$)`);
  return listed.stdout
    .split('\n')
    .filter((line) => server.test(line))
    .map((line) => Number.parseInt(line, 10))
    .filter((pid) => pid !== process.pid && pid !== process.ppid);
}
