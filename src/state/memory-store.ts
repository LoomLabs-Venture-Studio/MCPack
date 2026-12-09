/**
 * The in-memory {@link StateStore}: the reference implementation of the
 * contract (`test/support/store-contract.ts`) that Phase 19's file store must
 * also pass (D-18-07).
 *
 * - `commit` is one atomic compare-and-set batch: every `expect` version is
 *   checked, then every `put` is applied, or nothing is.
 * - Versions come from one store-wide counter, one step per batch, so a key
 *   that is deleted and written again never gets an old version back (no ABA).
 *   `expect: 0` means the key must not exist.
 * - `notAfter` is checked against the gate's time ({@link createGateClock}),
 *   which never goes backwards (ADR-001 §4.4).
 * - Records over `PERSISTED_LIMITS.recordBytes` and batches over
 *   `batchBytes` are refused before anything is applied (ADR-001 §4.6).
 * - `durable: false` (post-dispatch records) is applied in order like any
 *   other batch: there is nothing to flush in memory.
 * - `get(key, { fresh: true })` is the same read: there are no other copies to
 *   catch up on.
 *
 * Stored values are frozen copies, so a caller can neither change the store
 * through a value it put nor through one it read: a record is serialised
 * once, at commit, and parsed and frozen on its first read (one copy for
 * every read after).
 *
 * Enforce mode refuses this store outside tests (`assertStoreAllowed`,
 * ADR-001 §8 decision 6).
 *
 * @since v2.0 (Phase 18)
 */
import { PERSISTED_LIMITS } from '../contracts.js';
import type { CommitBatch, CommitResult, RecoveryReport, StateStore, Versioned } from './store.js';

// ─── The gate's time ────────────────────────────────────────────────────────────

/**
 * The gate's time (ADR-001 §4.4; red team RT-20): the larger of the system
 * clock and the highest record timestamp observed, plus the monotonic time
 * elapsed since. It never goes backwards, and it is in whole milliseconds.
 *
 * @since v2.0 (Phase 18)
 */
export interface GateClock {
  /** The gate's time: whole milliseconds since the epoch. */
  now(): number;
  /** Raise the floor to a record timestamp read from the store, rounded up to a whole millisecond. */
  observe(ts: number): void;
}

/**
 * @param source - the system clock and a monotonic clock, both in
 *   milliseconds; default `Date.now` and `performance.now`. The system
 *   clock gives whole milliseconds, as `Date.now` does.
 * @since v2.0 (Phase 18)
 */
export function createGateClock(
  source: { readonly wall?: () => number; readonly monotonic?: () => number } = {},
): GateClock {
  const wall = source.wall ?? Date.now;
  const monotonic = source.monotonic ?? (() => performance.now());
  let floor = wall();
  let floorAt = monotonic();
  let last = floor;
  const now = (): number => {
    // The monotonic clock is fractional, so its term is floored: every time the
    // gate writes (expiresAt, record timestamps, notAfter) is a whole millisecond.
    last = Math.max(wall(), Math.floor(floor + (monotonic() - floorAt)), last);
    return last;
  };
  return Object.freeze({
    now,
    observe(ts: number): void {
      if (Number.isFinite(ts) && ts > now()) {
        // Rounded up, so the gate's time stays at or above a fractional timestamp read from elsewhere.
        floor = Math.ceil(ts);
        floorAt = monotonic();
        last = floor;
      }
    },
  });
}

// ─── The store ──────────────────────────────────────────────────────────────────

/**
 * The in-memory store, with the gate clock its `notAfter` checks use.
 *
 * @since v2.0 (Phase 18)
 */
export interface MemoryStateStore extends StateStore {
  readonly durability: 'memory';
  readonly sharing: 'process';
  readonly clock: GateClock;
}

/** Conflict codes besides `notAfter` and `version:<key>`. */
const RECORD_INVALID = 'record_invalid';
const RECORD_TOO_LARGE = 'record_too_large';
const BATCH_TOO_LARGE = 'batch_too_large';

const ZERO_FINGERPRINT = `sha384:${'0'.repeat(96)}` as const;

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const inner of Object.values(value)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

/** The JSON form of a value, or undefined when it has none (undefined, a function, a cycle, a bigint). */
function toJson(value: unknown): string | undefined {
  try {
    return JSON.stringify(value) as string | undefined;
  } catch {
    return undefined;
  }
}

/**
 * A record's size as the record limit measures it, the UTF-8 bytes of
 * `JSON.stringify([key, value])`, from the value's JSON without building
 * that string: the brackets and the comma are 3 bytes.
 */
function recordBytes(key: string, json: string): number {
  return Buffer.byteLength(JSON.stringify(key), 'utf8') + Buffer.byteLength(json, 'utf8') + 3;
}

/**
 * A stored record: the JSON taken at commit, so nothing the caller does to
 * the value it put changes it, parsed and deep-frozen on its first read and
 * that frozen copy answered from then on.
 */
interface Entry {
  readonly version: number;
  json: string | undefined;
  frozen: Versioned<unknown> | undefined;
}

/** The entry's frozen copy, made on its first read. */
function readEntry(entry: Entry | undefined): Versioned<unknown> | undefined {
  if (entry === undefined) return undefined;
  if (entry.frozen === undefined) {
    entry.frozen = deepFreeze({ version: entry.version, value: JSON.parse(entry.json!) as unknown });
    entry.json = undefined;
  }
  return entry.frozen;
}

/**
 * @since v2.0 (Phase 18)
 */
export function createMemoryStateStore(options: { readonly clock?: GateClock } = {}): MemoryStateStore {
  const clock = options.clock ?? createGateClock();
  const data = new Map<string, Entry>();
  let version = 0;
  let closed = false;

  const ensureOpen = (): void => {
    if (closed) throw new Error('MCPack: the state store is closed.');
  };

  const commit = async (batch: CommitBatch): Promise<CommitResult> => {
    ensureOpen();
    // Yield once, as a real store does, so concurrent callers interleave.
    await Promise.resolve();
    ensureOpen();

    // One serialisation per record: its JSON is both the size check and the stored copy.
    const writes: [string, string | null][] = [];
    let batchBytes = 0;
    for (const [key, value] of Object.entries(batch.put)) {
      if (value === null) {
        writes.push([key, null]);
        continue;
      }
      const json = toJson(value);
      if (json === undefined) return { ok: false, conflict: RECORD_INVALID };
      const bytes = recordBytes(key, json);
      if (bytes > PERSISTED_LIMITS.recordBytes) return { ok: false, conflict: RECORD_TOO_LARGE };
      batchBytes += bytes;
      writes.push([key, json]);
    }
    if (batchBytes > PERSISTED_LIMITS.batchBytes) return { ok: false, conflict: BATCH_TOO_LARGE };

    if (batch.notAfter !== undefined && clock.now() >= batch.notAfter) return { ok: false, conflict: 'notAfter' };

    for (const [key, expected] of Object.entries(batch.expect ?? {})) {
      if ((data.get(key)?.version ?? 0) !== expected) return { ok: false, conflict: `version:${key}` };
    }

    version += 1;
    for (const [key, json] of writes) {
      if (json === null) data.delete(key);
      else data.set(key, { version, json, frozen: undefined });
    }
    return { ok: true };
  };

  return Object.freeze({
    durability: 'memory' as const,
    sharing: 'process' as const,
    clock,
    async open(): Promise<RecoveryReport> {
      ensureOpen();
      return Object.freeze({
        records: data.size,
        epoch: 1,
        configGeneration: 0,
        configFingerprint: ZERO_FINGERPRINT,
        tornTailBytes: 0,
      });
    },
    async get<T>(key: string): Promise<Versioned<T> | undefined> {
      ensureOpen();
      return readEntry(data.get(key)) as Versioned<T> | undefined;
    },
    commit,
    async *scan(prefix: string, opts: { readonly limit?: number } = {}): AsyncIterable<readonly [string, Versioned<unknown>]> {
      ensureOpen();
      const keys = [...data.keys()].filter((key) => key.startsWith(prefix)).sort();
      for (const key of keys.slice(0, opts.limit ?? keys.length)) {
        const entry = readEntry(data.get(key));
        if (entry !== undefined) yield [key, entry] as const;
      }
    },
    async close(): Promise<void> {
      closed = true;
    },
  });
}
