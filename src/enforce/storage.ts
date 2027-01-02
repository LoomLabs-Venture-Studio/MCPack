/**
 * Whether a secret's file is in memory or on a disk ("Keys at rest" in docs/enforce-mode.md).
 *
 * In enforce mode a key file, a `secretFiles` or a `secretHeaders` file must be on `tmpfs` or `ramfs`. It is judged
 * twice: by its path, by the `secrets` check, before anything is read or started; and on the open file, by MCPack's
 * own readers, before they read a byte. The second look holds for a call of the reader made from the start's own calls
 * while an enforce start loads its secrets, a `KeyProvider` wrapped around `fileKeyProvider` included, so a file that was
 * swapped, or that the configuration doesn't show, is refused too. In watch mode, and in the commands, nothing here refuses anything.
 *
 * Node has no `fstatfs`, so the open file is judged through `/proc/self/fd/<n>`: the kernel's own link to that file,
 * whatever its name leads to by then. Where that can't be read, the answer is "can't tell", which is refused. So is
 * every system but Linux: macOS's `statfs` names no type MCPack could go by.
 *
 * @since v2.0 (Phase 21)
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { statfsSync } from 'node:fs';
import { FS_MAGIC } from '../journal/fs-check.js';
import { showPath } from './walk.js';
import type { PathError } from './walk.js';

/** `statfs` of a path (a number: of an open file, by its descriptor): `f_type` as an unsigned 32-bit number, or the error's code. */
export type FileSystemRead = (at: string | number) => number | PathError;

/** The seam members these reads take (`src/enforce/io.ts` declares them for the gate). */
export interface StorageIo {
  readonly platform?: string;
  readonly fileSystem?: FileSystemRead;
}

/**
 * Where a file is; `denied` when the system refused permission to ask, `untold` when MCPack can't tell for another
 * reason. Only `memory` is accepted.
 */
export type Storage = 'memory' | 'disk' | 'missing' | 'denied' | 'untold';

/** The ways a file MCPack couldn't judge is refused. */
export type NotJudged = 'denied' | 'untold';

/** The file systems that are memory. An overlay, a FUSE mount or `hugetlbfs` isn't one, whatever is below it. */
const MEMORY: ReadonlySet<number> = new Set([FS_MAGIC.TMPFS_MAGIC, FS_MAGIC.RAMFS_MAGIC]);

function systemFileSystem(at: string | number): number | PathError {
  try {
    // As a BigInt: a sign-extended 64-bit type would lose its low bits as a number.
    const { type } = statfsSync(typeof at === 'number' ? `/proc/self/fd/${at}` : at, { bigint: true });
    return Number(BigInt.asUintN(32, type));
  } catch (error: unknown) {
    const code = (error as { code?: unknown } | null)?.code;
    return { error: typeof code === 'string' ? code : 'error' };
  }
}

/** Where the file at a path, or an open file, is. A path is judged at what it leads to, itself and not its directory. */
export function storageOf(at: string | number, io: StorageIo): Storage {
  if ((io.platform ?? process.platform) !== 'linux') return 'untold';
  const read = (io.fileSystem ?? systemFileSystem)(at);
  if (typeof read === 'number') return MEMORY.has(read) ? 'memory' : 'disk';
  if (read.error === 'EACCES' || read.error === 'EPERM') return 'denied';
  return typeof at === 'string' && (read.error === 'ENOENT' || read.error === 'ENOTDIR') ? 'missing' : 'untold';
}

/** What a refusal says of a file on a disk, after naming it. */
export const ON_DISK = 'is on a disk in plain text: keep it only in memory';

/** The key file's refusal, the same from the check and from the reader. */
export function keyFileOnDisk(path: string): string {
  return `the key file ${showPath(path)} ${ON_DISK}, or give config.keys a KeyProvider`;
}

/** Why MCPack couldn't judge a file, without naming it. */
export function notJudgedReason(why: NotJudged): string {
  return why === 'denied'
    ? 'MCPack was refused permission to ask whether a file is in memory'
    : "MCPack can't tell on this system whether a file is in memory";
}

/** The refusal for a file MCPack couldn't judge. */
export function cannotTell(path: string, why: NotJudged): string {
  return `${showPath(path)}: ${notJudgedReason(why)}`;
}

/** One enforce start while it loads its secrets. `refusal`: the key file's, once its reader refused it. */
interface EnforceStart {
  readonly io: StorageIo;
  refusal?: string;
}

const STARTS = new AsyncLocalStorage<EnforceStart>();

/** The enforce start this call belongs to, or undefined: watch mode, a command, or a caller outside any start. */
export function enforceStart(): EnforceStart | undefined {
  return STARTS.getStore();
}

/** The second look: where the file open as `fd` is, unless it is in memory or no enforce start is reading it. */
export function refusedStorage(fd: number): 'disk' | NotJudged | undefined {
  const start = STARTS.getStore();
  const storage = start === undefined ? 'memory' : storageOf(fd, start.io);
  if (storage === 'memory') return undefined;
  return storage === 'disk' || storage === 'denied' ? storage : 'untold';
}

/** Read an enforce start's credential files: every one MCPack's readers open in `read` must be in memory. `internals`: `assemble`'s own input. */
export function readInEnforceStart<T>(internals: { readonly enforceIo?: StorageIo | undefined }, read: () => T): T {
  return STARTS.run({ io: internals.enforceIo ?? {} }, read);
}

/**
 * Load an enforce start's keys. When MCPack's reader refused a key file, the start ends with that refusal, whatever the
 * provider that called the reader made of it: another error, or keys from somewhere else.
 */
export async function loadInEnforceStart<T>(io: StorageIo, load: () => Promise<T>): Promise<T> {
  const start: EnforceStart = { io };
  let loaded: T;
  try {
    loaded = await STARTS.run(start, load);
  } catch (error: unknown) {
    throw start.refusal === undefined ? error : new Error(start.refusal);
  }
  if (start.refusal !== undefined) throw new Error(start.refusal);
  return loaded;
}
