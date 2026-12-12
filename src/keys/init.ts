/**
 * `mcpack keys init <file> [--json]` (20-CONTRACTS-DRAFT §5.3
 * **[PUBLIC, STABLE]**; 19-FORMAT-DRAFT §4; plan 20-12b, Q3 C): a new
 * deployment key file, without hand-written JSON.
 *
 * - **The file** holds the five purposes in `KEY_PURPOSES` order, each
 *   `{ "active": { "id", "key" }, "retired": [] }`, with the key IDs `r1`,
 *   `s1`, `c1`, `w1` and `p1` and 32 random bytes from `randomBytes` as
 *   base64url: the shape `fileKeyProvider` reads.
 * - **Created safely.** An exclusive create (`O_CREAT | O_EXCL`, which also
 *   refuses a symbolic link at the path) with mode 0600, then `fchmod` to
 *   0600, so the mode holds under any umask; then the keys are written, the
 *   file `fsync`ed and closed, and its directory `fsync`ed. The directory
 *   must exist: it is never created.
 * - **Never overwrites.** An existing file (or anything else at the path) is
 *   refused and never touched. A file this run created but couldn't finish
 *   (a failed write, `fsync` or close, or a failed directory `fsync`) is
 *   removed, so the operator can run it again; its keys were never shown.
 * - **POSIX only**, like `fileKeyProvider`: refused on Windows.
 *
 * Nothing here returns or prints a key: the outcome names the file and the
 * key IDs only. `src/journal/tool.ts` prints it.
 *
 * @since v2.0 (Phase 20)
 */
import { randomBytes } from 'node:crypto';
import { constants, promises as fsp } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { KEY_BYTES, KEY_PURPOSES, type KeyPurpose } from './provider.js';

/**
 * The key ID `keys init` gives each purpose (§5.3).
 *
 * @since v2.0 (Phase 20)
 */
export const INITIAL_KEY_IDS: Readonly<Record<KeyPurpose, string>> = Object.freeze({
  request: 'r1',
  requestState: 's1',
  content: 'c1',
  webhook: 'w1',
  principal: 'p1',
});

/** The key file's mode: readable and writable by its owner only, as `fileKeyProvider` requires. */
export const KEY_FILE_MODE = 0o600;

/**
 * The refusal on Windows (exit 1), after `mcpack: `.
 *
 * @since v2.0 (Phase 20)
 */
export const KEYS_INIT_POSIX_ONLY =
  'keys init is POSIX only, like fileKeyProvider, which reads the file it writes: on Windows supply keys as config fields or through a KeyProvider';

/**
 * The file calls `keys init` makes; tests replace them to make a step fail.
 *
 * @internal
 */
export interface KeyFileIo {
  open(path: string, flags: number, mode?: number): Promise<FileHandle>;
  unlink(path: string): Promise<void>;
}

const NODE_IO: KeyFileIo = {
  open: (path, flags, mode) => fsp.open(path, flags, mode),
  unlink: (path) => fsp.unlink(path),
};

/**
 * What {@link initKeyFile} did: `ok` with the file's absolute path and the
 * key IDs; `refused` (exit 1) when something is at the path or on Windows;
 * `io` (exit 4) for any other failure. Messages carry no key.
 *
 * @internal
 */
export type KeyFileInitOutcome =
  | { readonly status: 'ok'; readonly file: string; readonly keyIds: Readonly<Record<KeyPurpose, string>> }
  | { readonly status: 'refused' | 'io'; readonly message: string };

/** @internal */
export interface KeyFileInitOptions {
  /** Default `process.platform`. */
  readonly platform?: NodeJS.Platform;
  readonly io?: KeyFileIo;
}

/** An error's code (`EEXIST`, `EIO`, …), or its kind when it has none. */
function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^E[A-Z0-9]+$/.test(code)) return code;
  return error instanceof Error ? error.name : typeof error;
}

/** The key file's text: one purpose per line, as 19-FORMAT-DRAFT §4 shows it, each with a fresh key. */
function keyFileText(): string {
  const lines = KEY_PURPOSES.map((purpose) => {
    const key = randomBytes(KEY_BYTES).toString('base64url');
    return `  ${JSON.stringify(purpose)}: { "active": { "id": ${JSON.stringify(INITIAL_KEY_IDS[purpose])}, "key": ${JSON.stringify(key)} }, "retired": [] }`;
  });
  return `{\n${lines.join(',\n')}\n}\n`;
}

/** `fsync` a directory, so the file created in it survives a crash. Filesystems that can't (EINVAL) are skipped, as the file sink skips them. */
async function syncDir(io: KeyFileIo, dir: string): Promise<void> {
  const handle = await io.open(dir, constants.O_RDONLY);
  try {
    await handle.sync();
  } catch (error: unknown) {
    if (codeOf(error) !== 'EINVAL') throw error;
  } finally {
    await handle.close();
  }
}

/**
 * Write a new key file at `file` (module comment; §5.3). Never rejects.
 *
 * @internal
 */
export async function initKeyFile(file: string, options: KeyFileInitOptions = {}): Promise<KeyFileInitOutcome> {
  if ((options.platform ?? process.platform) === 'win32') return { status: 'refused', message: KEYS_INIT_POSIX_ONLY };
  const io = options.io ?? NODE_IO;
  const path = resolve(file);
  const dir = dirname(path);
  let handle: FileHandle;
  try {
    handle = await io.open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, KEY_FILE_MODE);
  } catch (error: unknown) {
    const code = codeOf(error);
    if (code === 'EEXIST') return { status: 'refused', message: `${JSON.stringify(path)} already exists, and keys init never overwrites a file: nothing was changed` };
    if (code === 'ENOENT') return { status: 'io', message: `there is no directory ${JSON.stringify(dir)} for the key file: create it first; nothing was written` };
    return { status: 'io', message: `the key file ${JSON.stringify(path)} could not be created (${code}): nothing was written` };
  }
  let failure: { error: unknown } | undefined;
  try {
    // fchmod: the create's mode went through the umask; this one doesn't.
    await handle.chmod(KEY_FILE_MODE);
    await handle.writeFile(keyFileText(), 'utf8');
    await handle.sync();
  } catch (error: unknown) {
    failure = { error };
  }
  try {
    await handle.close();
  } catch (error: unknown) {
    failure ??= { error };
  }
  if (failure === undefined) {
    try {
      await syncDir(io, dir);
    } catch (error: unknown) {
      failure = { error };
    }
  }
  if (failure !== undefined) {
    // The file this run created and couldn't finish: remove it, so keys init can run again. Its keys were never shown.
    const removed = await io.unlink(path).then(
      () => true,
      () => false,
    );
    const after = removed ? 'so it was removed: no key file was made' : 'and it could not be removed: remove it before running keys init again';
    return { status: 'io', message: `the key file ${JSON.stringify(path)} could not be written (${codeOf(failure.error)}), ${after}` };
  }
  return { status: 'ok', file: path, keyIds: INITIAL_KEY_IDS };
}
