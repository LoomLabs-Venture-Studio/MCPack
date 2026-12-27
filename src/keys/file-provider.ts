/**
 * Key-file provider (D-18-03).
 *
 * Reads the five deployment keys from one JSON file shaped like
 * `DeploymentKeysConfig`, with keys as base64 or base64url text. Before
 * reading, the file must be a regular file (not a symlink), readable and
 * writable by its owner only (`mode & 0o077 === 0`), and owned by the process
 * user. The file is opened with `O_NOFOLLOW` and checked again on the open
 * descriptor, so it cannot be swapped between the check and the read.
 *
 * POSIX only: on Windows the provider refuses, because file modes and owners
 * do not describe who can read the file there.
 *
 * @since v2.0 (Phase 18)
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { KEY_PURPOSES, ringFromConfig, type KeyProvider, type KeyPurpose, type KeyRing } from './provider.js';

/**
 * Options for {@link fileKeyProvider}.
 *
 * @since v2.0 (Phase 18)
 */
export interface FileKeyProviderOptions {
  /** Path to the JSON key file. */
  path: string;
}

/**
 * A `KeyProvider` that reads a JSON key file after checking its type, mode
 * and owner. The file is read once, on the first `load`.
 *
 * @since v2.0 (Phase 18)
 */
export function fileKeyProvider(options: FileKeyProviderOptions): KeyProvider {
  if (process.platform === 'win32') {
    throw new Error(
      'MCPack: the key-file provider is POSIX only; on Windows supply keys as config fields or through a KeyProvider.',
    );
  }
  if (typeof options !== 'object' || options === null || typeof options.path !== 'string' || options.path === '') {
    throw new Error('MCPack: fileKeyProvider needs { path } naming the key file.');
  }
  const path = options.path;
  let rings: Promise<Map<KeyPurpose, KeyRing>> | undefined;
  const provider: KeyProvider = Object.freeze({
    name: 'file',
    load: async (purpose: KeyPurpose) => {
      rings ??= readKeyFile(path);
      return (await rings).get(purpose) as KeyRing;
    },
  });
  FILE_KEY_PATHS.set(provider, path);
  return provider;
}

/**
 * The path each `fileKeyProvider` was made with (21A-09b; draft §1.5 step 1). Internal: the configuration snapshot
 * reads it once, and 21A-12a's owner check reads it from there. Not exported from the package.
 */
const FILE_KEY_PATHS = new WeakMap<object, string>();

/** The path `provider` was made with by {@link fileKeyProvider}, or undefined for any other provider. @internal */
export function fileKeyProviderPath(provider: unknown): string | undefined {
  return typeof provider === 'object' && provider !== null ? FILE_KEY_PATHS.get(provider) : undefined;
}

/**
 * Why a file or directory MCPack reads isn't one it trusts (21A-12b; draft §1.4 "Each path"): a link, something of
 * the wrong type, group or other access, or another user's.
 *
 * @internal
 */
export type FileFinding =
  | { readonly kind: 'symlink' }
  | { readonly kind: 'type' }
  | { readonly kind: 'mode'; readonly mode: number }
  | { readonly kind: 'owner'; readonly uid: number };

/** The members of a `Stats` the checks read. */
export interface OwnStats {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  readonly mode: number;
  readonly uid: number;
}

/**
 * The first reason `stats` isn't a private regular file (or, with `directory`, directory) owned by the user running
 * MCPack, or undefined. Where Node has no `getuid` (Windows) the owner isn't judged.
 *
 * @internal
 */
export function ownFinding(stats: OwnStats, directory = false): FileFinding | undefined {
  if (stats.isSymbolicLink()) return { kind: 'symlink' };
  if (!(directory ? stats.isDirectory() : stats.isFile())) return { kind: 'type' };
  // Where there are no POSIX modes or owners (native Windows) only the type is judged.
  if (process.platform === 'win32') return undefined;
  if ((stats.mode & 0o077) !== 0) return { kind: 'mode', mode: stats.mode & 0o777 };
  const uid = process.getuid?.();
  if (uid !== undefined && stats.uid !== uid) return { kind: 'owner', uid: stats.uid };
  return undefined;
}

/**
 * What a refusal says of a file {@link readCheckedFile} didn't trust, as the key file's refusal says it (21A-13a: a
 * proxy upstream's secret files; draft §1.3): `is a symbolic link`, `is not a regular file`, `is readable or writable
 * by group or others (mode 644)`, `is not owned by the user running MCPack`.
 *
 * @internal
 */
export function checkedFileReason(finding: FileFinding): string {
  switch (finding.kind) {
    case 'symlink':
      return 'is a symbolic link';
    case 'type':
      return 'is not a regular file';
    case 'mode':
      return `is readable or writable by group or others (mode ${finding.mode.toString(8)})`;
    case 'owner':
      return 'is not owned by the user running MCPack';
  }
}

/** `open` refused to follow a link: `ELOOP` on Linux and macOS, `EMLINK` on the BSDs. */
export function isLinkRefusal(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'ELOOP' || code === 'EMLINK';
}

/**
 * Read `path` the way the key file always was (21A-12b; draft §1.4 "Each path"): `lstat`, then open with
 * `O_NOFOLLOW`, then `fstat` on the descriptor before any byte is read, so the file can't be swapped between the
 * check and the read. Returns the bytes, or why the file isn't trusted. A read or open that fails (a missing file)
 * throws its own error. With `maxBytes`, at most `maxBytes + 1` bytes are read: one more than allowed is enough to
 * refuse.
 *
 * @internal
 */
export function readCheckedFile(path: string, options: { readonly maxBytes?: number } = {}): { readonly bytes: Buffer } | FileFinding {
  const before = ownFinding(lstatSync(path));
  if (before !== undefined) return before;
  let fd: number;
  try {
    // O_NONBLOCK: a FIFO swapped in after the lstat must not hang startup; the `fstat` below refuses it.
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error: unknown) {
    if (isLinkRefusal(error)) return { kind: 'symlink' };
    throw error;
  }
  try {
    const after = ownFinding(fstatSync(fd));
    if (after !== undefined) return after;
    if (options.maxBytes === undefined) return { bytes: readFileSync(fd) };
    const buffer = Buffer.alloc(options.maxBytes + 1);
    let length = 0;
    for (;;) {
      const n = readSync(fd, buffer, length, buffer.length - length, null);
      length += n;
      if (n === 0 || length === buffer.length) break;
    }
    return { bytes: buffer.subarray(0, length) };
  } finally {
    closeSync(fd);
  }
}

async function readKeyFile(path: string): Promise<Map<KeyPurpose, KeyRing>> {
  const read = readCheckedFile(path);
  if (!('bytes' in read)) throw new Error(keyFileRefusal(read));
  const text = read.bytes.toString('utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Never repeat the parser's message: it can quote file content.
    throw new Error('MCPack: the key file is not valid JSON.');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('MCPack: the key file must hold a JSON object with request, requestState, content, webhook and principal.');
  }
  const out = new Map<KeyPurpose, KeyRing>();
  for (const purpose of KEY_PURPOSES) {
    out.set(purpose, ringFromConfig((parsed as Record<string, unknown>)[purpose], `key file ${purpose}`));
  }
  return out;
}

/** The refusal for a key file that isn't trusted (unchanged since Phase 18). */
function keyFileRefusal(finding: FileFinding): string {
  switch (finding.kind) {
    case 'symlink':
      return 'MCPack: the key file is a symlink; name the file itself.';
    case 'type':
      return 'MCPack: the key file is not a regular file.';
    case 'mode':
      return `MCPack: the key file is readable or writable by group or others (mode ${finding.mode.toString(8)}); run chmod 600 on it.`;
    case 'owner':
      return 'MCPack: the key file is not owned by the user running MCPack.';
  }
}
