/**
 * The journal directory's rules (19-FORMAT-DRAFT §1, §11.1; ADR-001 §4.3,
 * §4.4; plan 19-03).
 *
 * - `journal.dir` must be an absolute path.
 * - It and its subdirectories are created with mode 0700 when missing,
 *   parents included. An existing one must be a real directory (not a
 *   symbolic link) that belongs to this user with mode 0700; anything else
 *   refuses startup.
 * - A directory is `fsync`ed after anything is created, linked or renamed
 *   in it, so the new name survives a crash (ADR-001 §4.4).
 *
 * The filesystem checks (`fs-check.ts`) run before this, on the directory or
 * on its nearest existing parent, so a directory is never created on a
 * filesystem that will be refused.
 *
 * Only this module and the lock module name the lock directory (red team
 * RT-17): nothing else in MCPack may open anything in it.
 *
 * @since v2.0 (Phase 19)
 */
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { OpenMode } from 'node:fs';
import type { FileOps } from './fileops.js';

/**
 * The journal directory's subdirectories (19-FORMAT-DRAFT §1). `evidence` and
 * `approver` are created only when used ({@link ensureJournalSubdir}).
 *
 * @since v2.0 (Phase 19)
 */
export const JOURNAL_SUBDIRS = ['quarantine', 'locks', 'duties', 'evidence', 'approver'] as const;

/** @since v2.0 (Phase 19) */
export type JournalSubdir = (typeof JOURNAL_SUBDIRS)[number];

/**
 * The subdirectories every journal directory has; the others are made on
 * first use.
 *
 * @since v2.0 (Phase 19)
 */
export const ALWAYS_SUBDIRS: readonly JournalSubdir[] = Object.freeze(['quarantine', 'locks', 'duties'] as const);

/**
 * The lock directory, for the lock module only (red team RT-17).
 *
 * @since v2.0 (Phase 19)
 */
export function locksDir(journalDir: string): string {
  return join(journalDir, 'locks');
}

/** @since v2.0 (Phase 19) */
export interface JournalDirOptions {
  readonly fileOps: FileOps;
  /** The user the directory must belong to. Default: this process's (`process.getuid()`). */
  readonly uid?: number;
}

/**
 * The §11.1 refusal on native Windows (Q7 (a)), for 19-07's startup check too.
 *
 * @since v2.0 (Phase 19)
 */
export const NATIVE_WINDOWS_REFUSAL =
  "MCPack: the durable journal isn't available on native Windows in 2.0. Run the server inside WSL; see docs/journal.md.";

function errorCode(err: unknown): unknown {
  return (err as { code?: unknown } | null)?.code;
}

function currentUid(options: JournalDirOptions): number {
  if (options.uid !== undefined) return options.uid;
  // process.getuid is missing only on native Windows (Q7 (a)).
  if (typeof process.getuid !== 'function') throw new Error(NATIVE_WINDOWS_REFUSAL);
  return process.getuid();
}

function octal(mode: number): string {
  return `0${mode.toString(8).padStart(3, '0')}`;
}

/** `lstat`, or `null` when nothing is at `path`. */
async function lstatOrNull(ops: FileOps, path: string) {
  try {
    return await ops.lstat(path);
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return null;
    throw err;
  }
}

/** Creates one directory with mode 0700 (whatever the umask) and makes its name durable. */
async function makeDir(ops: FileOps, path: string): Promise<void> {
  try {
    await ops.mkdir(path, 0o700);
  } catch (err) {
    // Another copy created it first (copies start together): check it like any existing one.
    if (errorCode(err) === 'EEXIST') return;
    throw err;
  }
  await ops.chmod(path, 0o700);
  await ops.fsyncDir(dirname(path));
}

/** Refuses anything at `path` but a directory of this user's with mode 0700. */
async function checkDir(ops: FileOps, path: string, label: string, uid: number): Promise<void> {
  const stats = await ops.lstat(path);
  if (stats.isSymbolicLink()) {
    throw new Error(`MCPack: ${label} must be a directory, not a symbolic link, but "${path}" is one.`);
  }
  if (!stats.isDirectory()) throw new Error(`MCPack: ${label} "${path}" exists but isn't a directory.`);
  const mode = stats.mode & 0o777;
  const problems: string[] = [];
  if (stats.uid !== uid) problems.push(`belongs to user ${stats.uid} (not ${uid})`);
  if (mode !== 0o700) problems.push(`has mode ${octal(mode)}`);
  if (problems.length > 0) {
    throw new Error(`MCPack: ${label} must belong to this user with mode 0700, but it ${problems.join(' and ')}.`);
  }
}

async function ensureSubdir(ops: FileOps, root: string, name: JournalSubdir, uid: number): Promise<string> {
  const path = join(root, name);
  if ((await lstatOrNull(ops, path)) === null) await makeDir(ops, path);
  await checkDir(ops, path, `the journal directory's ${name}/`, uid);
  return path;
}

/**
 * Creates `journal.dir` (and missing parents) and the subdirectories every
 * journal has ({@link ALWAYS_SUBDIRS}) with mode 0700, or checks them when
 * they exist. Resolves with the directory's normalised path.
 *
 * Refused (startup, §11.1): a relative path; an existing directory, or
 * subdirectory, that isn't this user's with mode 0700, is a symbolic link, or
 * isn't a directory.
 *
 * @since v2.0 (Phase 19)
 */
export async function prepareJournalDir(dir: string, options: JournalDirOptions): Promise<string> {
  if (!isAbsolute(dir)) throw new Error(`MCPack: config.journal.dir must be an absolute path, but it is "${dir}".`);
  const ops = options.fileOps;
  const uid = currentUid(options);
  // resolve() drops a trailing slash, which would make lstat follow a symbolic link.
  const root = resolve(dir);

  if ((await lstatOrNull(ops, root)) === null) {
    const missing: string[] = [root];
    for (let parent = dirname(root); (await lstatOrNull(ops, parent)) === null; parent = dirname(parent)) {
      missing.push(parent);
    }
    for (const path of missing.reverse()) await makeDir(ops, path);
  }
  await checkDir(ops, root, 'the journal directory', uid);

  for (const name of ALWAYS_SUBDIRS) await ensureSubdir(ops, root, name, uid);
  return root;
}

/**
 * Creates one subdirectory of a prepared journal directory on first use
 * (`evidence/`, `approver/`), or checks it. Resolves with its path.
 *
 * @since v2.0 (Phase 19)
 */
export async function ensureJournalSubdir(root: string, name: JournalSubdir, options: JournalDirOptions): Promise<string> {
  return ensureSubdir(options.fileOps, root, name, currentUid(options));
}

/**
 * Creates a file (by default only if it doesn't exist, mode 0600) and
 * `fsync`s its directory, so the name survives a crash. Resolves with the
 * open descriptor.
 *
 * @since v2.0 (Phase 19)
 */
export async function createFileDurably(ops: FileOps, path: string, flags: OpenMode = 'wx+', mode = 0o600): Promise<number> {
  const fd = await ops.open(path, flags, mode);
  await ops.fsyncDir(dirname(path));
  return fd;
}

/**
 * Renames, then `fsync`s the target's directory, and the source's when it
 * differs.
 *
 * @since v2.0 (Phase 19)
 */
export async function renameDurably(ops: FileOps, oldPath: string, newPath: string): Promise<void> {
  await ops.rename(oldPath, newPath);
  await ops.fsyncDir(dirname(newPath));
  if (dirname(oldPath) !== dirname(newPath)) await ops.fsyncDir(dirname(oldPath));
}

/**
 * Hard-links, then `fsync`s the new name's directory.
 *
 * @since v2.0 (Phase 19)
 */
export async function linkDurably(ops: FileOps, existingPath: string, newPath: string): Promise<void> {
  await ops.link(existingPath, newPath);
  await ops.fsyncDir(dirname(newPath));
}
