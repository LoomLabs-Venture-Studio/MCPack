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
 *   which never goes backwards (ADR-001 §4.4; D-18-51).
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
import { assertStateKeys } from './records.js';
import type { CommitBatch, CommitResult, KeyRead, RecoveryReport, StateStore, Versioned } from './store.js';

// ─── The gate's time ────────────────────────────────────────────────────────────

/**
 * How far the system clock may fall behind the gate's high-water mark before
 * the clock alarm is raised (D-18-51): 5 s. Within it the gate's time holds
 * at the mark and nothing is refused. Not configurable.
 *
 * @since v2.0 (Phase 18)
 */
export const CLOCK_TOLERANCE_MS = 5_000;

/**
 * The system clock behind the gate's high-water mark, as of the clock's last
 * reading (D-18-51). `active` is the clock alarm: more than
 * {@link CLOCK_TOLERANCE_MS} behind.
 *
 * @since v2.0 (Phase 18)
 */
export interface ClockStep {
  /** Whole milliseconds the system clock was behind the high-water mark; more than 0. */
  readonly stepMs: number;
  /** More than {@link CLOCK_TOLERANCE_MS} behind: the clock alarm is active. */
  readonly active: boolean;
}

/**
 * The gate's time (D-18-51, which replaces ADR-001 RT-20's monotonic carry):
 * the system clock, never below a high-water mark, the highest time the
 * clock has returned or read through {@link GateClock.observe}. There is no
 * monotonic term, so a fast monotonic clock can't move it. It never goes
 * backwards, and it is in whole milliseconds.
 *
 * @since v2.0 (Phase 18)
 */
export interface GateClock {
  /** The gate's time: whole milliseconds since the epoch. */
  now(): number;
  /** Raise the high-water mark to a record timestamp read from the store, rounded up to a whole millisecond. */
  observe(ts: number): void;
  /**
   * How far the system clock was behind the high-water mark at the last
   * {@link now} or {@link observe}; undefined when it was not behind. Reads
   * no clock: read the time first.
   */
  alarm(): ClockStep | undefined;
  /**
   * Lower the high-water mark to `to` (floored to a whole millisecond), then
   * read the system clock: the gate's time is the system clock again, never
   * below `to`. The one way the gate's time goes down, used only for a
   * `clock` reset record (19-14; FU-07; board Q8 (a)): the file store calls
   * it when it writes one or reads one, so every copy resets at the same
   * point of the journal.
   *
   * @since v2.0 (Phase 19)
   */
  reset(to: number): void;
}

/**
 * @param source - the system clock in whole milliseconds; default
 *   `Date.now`. A fractional reading is floored.
 * @since v2.0 (Phase 18)
 */
export function createGateClock(source: { readonly wall?: () => number } = {}): GateClock {
  const wall = source.wall ?? Date.now;
  let highWater = Math.floor(wall());
  /** How far the system clock was behind the high-water mark at the last reading; 0 when it was not. */
  let behind = 0;
  const now = (): number => {
    const reading = Math.floor(wall());
    if (reading >= highWater) {
      highWater = reading;
      behind = 0;
    } else {
      // Behind: the gate's time holds at the mark, so time never goes backwards and nothing un-expires.
      behind = highWater - reading;
    }
    return highWater;
  };
  return Object.freeze({
    now,
    observe(ts: number): void {
      // Rounded up, so the gate's time stays at or above a fractional timestamp read from elsewhere.
      if (Number.isFinite(ts)) highWater = Math.max(highWater, Math.ceil(ts));
      // A record from the future puts the system clock behind the new mark.
      now();
    },
    alarm(): ClockStep | undefined {
      return behind === 0 ? undefined : Object.freeze({ stepMs: behind, active: behind > CLOCK_TOLERANCE_MS });
    },
    reset(to: number): void {
      // A clock reset record (19-14): the mark drops to the reset's time, and the system clock takes over from there.
      if (Number.isFinite(to)) highWater = Math.floor(to);
      now();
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
    async getMany(keys: readonly string[]): Promise<readonly KeyRead[]> {
      ensureOpen();
      assertStateKeys(keys);
      return keys.map((key) => {
        const entry = readEntry(data.get(key));
        return Object.freeze({ version: entry?.version ?? 0, value: entry?.value, queued: false });
      });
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
