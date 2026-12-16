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
import { constants, promises as fs } from 'node:fs';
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

/** Refuse anything but a private regular file owned by this user. */
function checkStats(stats: { isFile(): boolean; isSymbolicLink(): boolean; mode: number; uid: number }): void {
  if (stats.isSymbolicLink()) throw new Error('MCPack: the key file is a symlink; name the file itself.');
  if (!stats.isFile()) throw new Error('MCPack: the key file is not a regular file.');
  if ((stats.mode & 0o077) !== 0) {
    throw new Error(
      `MCPack: the key file is readable or writable by group or others (mode ${(stats.mode & 0o777).toString(8)}); ` +
        'run chmod 600 on it.',
    );
  }
  const uid = process.getuid?.();
  if (stats.uid !== uid) throw new Error('MCPack: the key file is not owned by the user running MCPack.');
}

async function readKeyFile(path: string): Promise<Map<KeyPurpose, KeyRing>> {
  checkStats(await fs.lstat(path));
  const handle = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let text: string;
  try {
    checkStats(await handle.stat());
    text = await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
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
