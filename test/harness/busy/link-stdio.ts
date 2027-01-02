/**
 * How the busy test's gate reaches its tool server over stdio. Another way to reach it (HTTPS) is another file with a
 * function of this shape; the load, the judge and the run know nothing of it.
 */
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Link } from './deployment.js';
import { UPSTREAM_ID } from './rules.js';

const SERVER = fileURLToPath(new URL('./tool-server.mjs', import.meta.url));

/** Each copy starts a tool server of its own; all of them write their lists into `folder`. */
export async function stdioLink(folder: string, plant?: string): Promise<Link> {
  const args = ['--no-warnings', SERVER, `--folder=${folder}`, ...(plant === undefined ? [] : [`--plant=${plant}`])];
  return { upstream: { id: UPSTREAM_ID, transport: 'stdio', command: process.execPath, args }, code: dirname(SERVER), stop: async () => undefined };
}
