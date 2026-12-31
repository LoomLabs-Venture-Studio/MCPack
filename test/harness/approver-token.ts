/**
 * Where a live-test server or self-check keeps the approver token `mcpack-approve` reads. On Linux the command takes it
 * over the gate's socket only from memory, so it is a file in `/dev/shm`; elsewhere it stays in the deployment's folder.
 */
import { lstatSync, rmSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';

/** `/dev/shm/<name>.token` on Linux, else `onDisk`. */
export const tokenPath = (name: string, onDisk: string): string => (process.platform === 'linux' ? `/dev/shm/${name}.token` : onDisk);

/**
 * Refuse a token file that isn't this user's own, mode 600 or stricter. A server creates it exclusively, but its name in
 * `/dev/shm` can be guessed, so one that is already there may be another account's: its token is never used.
 */
export function ownToken(path: string): void {
  const stat = lstatSync(path);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0 || (process.getuid !== undefined && stat.uid !== process.getuid())) {
    throw new Error(`${path} isn't this user's own private file: remove it, or have its owner remove it`);
  }
}

/** The name of one root of a deployment folder (`<dir>/<root>`): `<dir's name>-<root>`. */
export const rootTokenName = (root: string): string => `${basename(dirname(resolve(root)))}-${basename(root)}`;

/** Remove the token files of a deployment folder's roots, which don't live in the folder on Linux. */
export function removeRootTokens(dir: string, roots: readonly string[]): void {
  if (process.platform !== 'linux') return;
  for (const root of roots) rmSync(tokenPath(rootTokenName(`${dir}/${root}`), ''), { force: true });
}
