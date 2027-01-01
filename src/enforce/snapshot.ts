/**
 * The deep configuration snapshot (21A-09b; contracts draft §1.5 step 1, C21A-R2-12, B-21A-32).
 *
 * Until here `snapshotConfig` copied only the top-level keys, so a getter or a mutation of a nested value
 * (`config.journal.dir`) during a backend's start could give the check one value and the opening another. Now every
 * nested data value MCPack reads is copied here, once, each own key read exactly once, into frozen null-prototype
 * objects. A value with behaviour (a key provider, a sink, a checkpoint store, a risk engine, a verifier, a
 * resolver, a hook, a date, a map…) is kept by reference, and the fields MCPack takes from it are read once here
 * ({@link snapshotFacts}). The check, the opening of the journal, keys and manifest, the fingerprint and serving
 * read only the snapshot.
 *
 * @since v2.0 (Phase 21)
 */
import { keyLabel, ownKeysOnce, readOnce } from '../config-read.js';
import { fileKeyProviderPath } from '../keys/file-provider.js';

/**
 * The top-level keys whose values are data MCPack reads: copied deep. `evidence`'s `sink` and `keys` given as a
 * provider are behaviour and stay by reference (inside the copy); `enforce` is copied here and then normalised by
 * `readEnforceConfig`, which keeps its own frozen copy.
 */
const DATA_KEYS: readonly string[] = [
  // First: what `upstreams` copies by its own keys, a later key that shares it takes as copied, never by reference.
  'upstreams',
  'journal',
  'keys',
  'manifest',
  'enforce',
  'evidence',
  'developerApprover',
  'rulebook',
];

/**
 * Members of a data value that have behaviour and stay by reference: `config.evidence.sink` (an `EvidenceSink`, whose
 * checkpoint store and `fileEvidenceSink`'s reopen are found by identity). `readSink` reads its fields once.
 */
const BEHAVIOUR_MEMBERS: Readonly<Record<string, readonly string[]>> = { evidence: ['sink'] };

/** Objects with behaviour of their own: kept by reference wherever they stand, except inside `config.upstreams`. */
const BUILT_INS: readonly (abstract new (...args: never[]) => object)[] = [
  Date,
  RegExp,
  Map,
  Set,
  WeakMap,
  WeakSet,
  Promise,
  Error,
  ArrayBuffer,
];

/** How deep a value may nest before it is refused (a cycle is kept as a cycle, so this only bounds the stack). */
const MAX_DEPTH = 256;

const INDEX = /^(0|[1-9][0-9]*)$/;

/** What was read once from objects kept by reference. */
export interface SnapshotFacts {
  /** `config.keys` given as `fileKeyProvider({ path })`: the path it was made with (12a's owner check reads it). */
  readonly keyFilePath?: string;
}

const SNAPSHOTS = new WeakSet<object>();
const FACTS = new WeakMap<object, SnapshotFacts>();

/** True for an object {@link deepenConfig} already made. */
export function isConfigSnapshot(value: unknown): boolean {
  return typeof value === 'object' && value !== null && SNAPSHOTS.has(value);
}

/** The fields read once from the by-reference objects of one snapshot. */
export function snapshotFacts(snapshot: object): SnapshotFacts {
  return FACTS.get(snapshot) ?? Object.freeze({});
}

/** A `KeyProvider` as `resolveKeyProvider` tells one: an object with a `load` function. */
export function isProvider(value: unknown): boolean {
  return typeof value === 'object' && value !== null && typeof (value as { load?: unknown }).load === 'function';
}

/** A copy of key bytes: a plain `Uint8Array` of the same bytes (a `Buffer` becomes one). */
function copyBytes(view: ArrayBufferView): Uint8Array {
  return new Uint8Array(view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength));
}

/**
 * Copy `value` once. Arrays and objects with own enumerable keys become frozen copies (null prototype for an
 * object), each own key read once through its getter, a Proxy trap or a plain read; a cycle stays a cycle. Anything
 * else is kept as it is. `bytes`: copy byte arrays (key material) instead of keeping them. `byKeys`: no object is kept
 * by reference; a `Map`, an `Error` or a byte array is copied by its own keys like any other (`config.upstreams`,
 * whose entries the check, the watch line, the record and the start must all see alike).
 */
function copyValue(
  value: unknown,
  label: string,
  bytes: boolean,
  seen: Map<object, unknown>,
  depth: number,
  keep: readonly string[] = [],
  keepOdd: readonly string[] = [],
  byKeys = false,
): unknown {
  if (typeof value !== 'object' || value === null) return value;
  const known = seen.get(value);
  if (known !== undefined) return known;
  if (!byKeys) {
    if (ArrayBuffer.isView(value)) return bytes ? copyBytes(value) : value;
    if (BUILT_INS.some((builtIn) => value instanceof builtIn)) return value;
  }
  if (depth > MAX_DEPTH) throw new Error(`MCPack: ${label} is nested too deeply.`);
  if (Array.isArray(value)) {
    const length = readOnce(value, 'length', `${label}.length`) as number;
    const copy = new Array<unknown>(length);
    seen.set(value, copy);
    for (const key of ownKeysOnce(value, label)) {
      if (!INDEX.test(key) || Number(key) >= length) continue;
      const at = `${label}[${key}]`;
      copy[Number(key)] = copyValue(readOnce(value, key, at), at, bytes, seen, depth + 1, [], [], byKeys);
    }
    return Object.freeze(copy);
  }
  const copy = Object.create(null) as Record<string, unknown>;
  seen.set(value, copy);
  for (const key of ownKeysOnce(value, label)) {
    const member = readOnce(value, key, keyLabel(label, key));
    copy[key] =
      keep.includes(key) || (keepOdd.includes(key) && isOdd(member, keyLabel(label, key)))
        ? member
        : copyValue(member, keyLabel(label, key), bytes, seen, depth + 1, [], [], byKeys);
  }
  return Object.freeze(copy);
}

/**
 * `read`, refused without saying more than `label`: neither a label built from the operator's keys nor a getter's own
 * error is passed on (21B contracts §1.2: either may hold a credential written in the wrong place).
 */
export function unnamed<T>(label: string, read: () => T): T {
  try {
    return read();
  } catch {
    throw new Error(`MCPack: ${label} could not be read.`);
  }
}

/** An object that isn't a plain one: a class instance, a `Map`. A copy of its own keys could be empty. */
function isOdd(value: unknown, label: string): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return unnamed(label, () => {
    const prototype = Object.getPrototypeOf(value) as object | null;
    return prototype !== null && Object.getPrototypeOf(prototype) !== null;
  });
}

/** The members of an upstream entry that are kept as given when they are no plain object, so their check can refuse them. */
const UPSTREAM_KEPT_ODD: readonly string[] = ['headers', 'secretHeaders', 'secretFiles'];

/**
 * `config.upstreams` copied as {@link copyValue} copies it, with nothing kept by reference but the members of
 * {@link UPSTREAM_KEPT_ODD}, and every refusal stopping at its entry.
 */
function copyUpstreams(value: unknown, seen: Map<object, unknown>): unknown {
  const label = 'config.upstreams';
  if (!unnamed(label, () => Array.isArray(value))) {
    return unnamed(label, () => copyValue(value, label, false, seen, 0, [], [], true));
  }
  const list = value as unknown[];
  const length = unnamed(label, () => list.length);
  const copy = new Array<unknown>(length);
  seen.set(list, copy);
  for (const key of unnamed(label, () => Object.keys(list))) {
    if (!INDEX.test(key) || Number(key) >= length) continue;
    const at = `${label}[${key}]`;
    copy[Number(key)] = unnamed(at, () => copyValue(list[Number(key)], at, false, seen, 1, [], UPSTREAM_KEPT_ODD, true));
  }
  return Object.freeze(copy);
}

/**
 * Replace each data value of the top-level copy `top` by its deep copy, in place, and register `top` as a snapshot.
 * `top` is the null-prototype copy `snapshotConfig` made: its own values were read once already. `snapshotConfig` calls it once, on its own fresh copy. Unknown top-level keys are left alone: the unknown-key check refuses them next.
 *
 * @since v2.0 (Phase 21)
 */
export function deepenConfig(top: Record<string, unknown>): Record<string, unknown> {
  const seen = new Map<object, unknown>();
  let keyFilePath: string | undefined;
  for (const key of DATA_KEYS) {
    if (!Object.hasOwn(top, key)) continue;
    const value = top[key];
    if (key === 'keys' && isProvider(value)) {
      // A provider has behaviour: kept. A file provider's path was recorded when it was made.
      keyFilePath = fileKeyProviderPath(value);
      continue;
    }
    top[key] =
      key === 'upstreams'
        ? copyUpstreams(value, seen)
        : copyValue(value, keyLabel('config', key), key === 'keys', seen, 0, BEHAVIOUR_MEMBERS[key]);
  }
  SNAPSHOTS.add(top);
  FACTS.set(top, Object.freeze({ ...(keyFilePath === undefined ? {} : { keyFilePath }) }));
  return top;
}
