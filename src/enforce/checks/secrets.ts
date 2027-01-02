/**
 * The `secrets` check (docs/contracts.md §13.4, "Keys at rest"): no key or credential the configuration names is in
 * plain text on a disk. It reads no secret: it asks which file system each named file is on, and compares names.
 *
 * What it judges: `config.keys` (a key file's path; keys written as fields, or given through `configKeyProvider`, are in
 * the configuration, so on the disk), each `secretFiles` and `secretHeaders` file, each file `mcpack enforce check
 * --secret` names, and the names in `config.enforce.launcher.env`, whose values are in the launcher in plain text.
 *
 * It is never `pass` for a deployment that has a key or credential: MCPack sees that the system reports a memory file
 * system, not where the file came from, and it doesn't see what a `KeyProvider` reads. The operator's statement
 * `noSecretReadableFromDisk` covers that: `declared`.
 *
 * @since v2.0 (Phase 21)
 */
import { posix } from 'node:path';
import { credentialMatch } from '../../http-upstream.js';
import { isConfigKeyProvider } from '../../keys/config-provider.js';
import type { EnforceCheckInput, EnforceCheckResult } from '../check.js';
import { asOpened, pathFactsOf } from '../paths.js';
import type { PathCheckIo } from '../paths.js';
import { isProvider, snapshotFacts } from '../snapshot.js';
import { ON_DISK, cannotTell, keyFileOnDisk, storageOf } from '../storage.js';
import type { Storage, StorageIo } from '../storage.js';
import { showPath } from '../walk.js';

/** The check's fixed texts; the key file's and "can't tell" are the readers' too (`src/enforce/storage.ts`). */
export const SECRETS_DETAIL = Object.freeze({
  keysInConfig: 'config.keys holds the keys themselves: give a KeyProvider that fetches them, or fileKeyProvider with a file in memory',
  launcherEnv: (name: string) =>
    `config.enforce.launcher.env names ${name}, which looks like a credential, in plain text in the launcher: ` +
    "give a tool server's in secretFiles, and your own through a KeyProvider",
  secretFile: (id: string, what: string, path: string) => `upstream ${JSON.stringify(id)}: the secret file ${what} (${showPath(path)}) ${ON_DISK}`,
  namedFile: (path: string) => `the secret file ${showPath(path)} ${ON_DISK}`,
  missing: (path: string) => `${showPath(path)} isn't there: a file in memory is gone after a restart, so put it back first`,
  declared:
    'MCPack sees only that the system reports a memory file system, or that config.keys is a KeyProvider of your own, not where a key or credential comes from; ' +
    'config.enforce.declaration.noSecretReadableFromDisk covers it',
});

/** The variable a shell sets to its working directory: the one name the credential list holds that is no credential here. */
const WORKING_DIRECTORY = 'PWD';

function member(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

function namesOf(value: unknown): readonly string[] {
  return typeof value === 'object' && value !== null ? Object.keys(value) : [];
}

/** One file the configuration names, and what to say when it is on a disk. */
interface SecretFile {
  readonly path: string;
  readonly onDisk: string;
}

/** Every credential file of the tool servers, in the configuration's order. */
function credentialFiles(config: object): readonly SecretFile[] {
  const files: SecretFile[] = [];
  const add = (id: unknown, what: string, path: unknown): void => {
    // A shape that isn't a path is startup's own to refuse, in every mode.
    if (typeof path === 'string') files.push({ path, onDisk: SECRETS_DETAIL.secretFile(typeof id === 'string' ? id : '', what, path) });
  };
  const upstreams = member(config, 'upstreams');
  for (const upstream of Array.isArray(upstreams) ? upstreams : []) {
    const id = member(upstream, 'id');
    const named = member(upstream, 'secretFiles');
    for (const name of namesOf(named)) add(id, `for ${name}`, member(named, name));
    const headers = member(upstream, 'secretHeaders');
    namesOf(headers).forEach((name, index) => add(id, String(index + 1), member(member(headers, name), 'file')));
  }
  return files;
}

function judge(path: string, io: StorageIo): Storage {
  try {
    return storageOf(path, io);
  } catch {
    return 'untold';
  }
}

/** The key file's path as the reader will open it, or as given when the working directory can't be read. */
function resolved(path: string, io: PathCheckIo): string {
  try {
    return posix.isAbsolute(path) ? path : asOpened(path, pathFactsOf(io).cwd);
  } catch {
    return path;
  }
}

/**
 * The `secrets` check: `fail` with the first finding and how many more there are, `declared` when the deployment has a
 * key or credential and none is on a disk, `pass` when it has none.
 *
 * @since v2.0 (Phase 21)
 */
export function secretsCheck(input: EnforceCheckInput, io: StorageIo & PathCheckIo): EnforceCheckResult {
  const config = input.config ?? {};
  const files: SecretFile[] = [];
  const found: string[] = [];
  const keys = member(config, 'keys');
  const keyFile = snapshotFacts(config).keyFilePath;
  if (keyFile !== undefined) {
    const path = resolved(keyFile, io);
    files.push({ path, onDisk: keyFileOnDisk(path) });
  } else if (keys !== undefined && (!isProvider(keys) || isConfigKeyProvider(keys))) {
    found.push(SECRETS_DETAIL.keysInConfig);
  }
  files.push(...credentialFiles(config), ...(input.extraSecrets ?? []).map((path) => ({ path, onDisk: SECRETS_DETAIL.namedFile(path) })));
  for (const { path, onDisk } of files) {
    const storage = judge(path, io);
    if (storage === 'disk') found.push(onDisk);
    else if (storage === 'missing') found.push(SECRETS_DETAIL.missing(path));
    else if (storage === 'denied' || storage === 'untold') found.push(cannotTell(path, storage));
  }
  for (const name of Object.keys(input.enforce?.launcher.env ?? {})) {
    if (name !== WORKING_DIRECTORY && credentialMatch(name) !== undefined) found.push(SECRETS_DETAIL.launcherEnv(name));
  }
  const [first, ...more] = found;
  if (first !== undefined) return Object.freeze({ id: 'secrets', status: 'fail', detail: more.length === 0 ? first : `${first} (and ${more.length} more)` });
  return keys === undefined && files.length === 0
    ? Object.freeze({ id: 'secrets', status: 'pass', detail: '' })
    : Object.freeze({ id: 'secrets', status: 'declared', detail: SECRETS_DETAIL.declared });
}
