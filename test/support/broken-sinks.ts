/**
 * Evidence sinks for the conformance suite's own tests (20-09a; contracts
 * draft §2.2, §3.4): a correct in-memory sink, and broken variants of it,
 * each made to fail exactly the checks its name says.
 *
 * Every harness keeps its storage in memory by `storage` name, so a new
 * instance over the same name reaches the same data (I4), and gives the
 * suite's three hooks: the opener, `readBack` and `fault`. Their errors carry
 * {@link SENTINEL}, so a test can prove no report message quotes them.
 *
 * {@link fileSinks} is the reference file sink's harness (draft §3.5): its
 * `fault` hook goes through the sink's internal I/O seam
 * (`createFileEvidenceSink(options, io)`), the only way to take its storage
 * down from outside.
 */
import { promises as fsp } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { join, sep } from 'node:path';
import type { SinkOpener, SinkPlace } from '../../src/conformance/index.js';
import { createFileEvidenceSink } from '../../src/evidence/file-sink.js';
import type { FileSinkIo } from '../../src/evidence/file-sink.js';
import type { EvidenceSink } from '../../src/evidence/sink.js';
import type { EvidenceRecord } from '../../src/state/store.js';

/** In every error a sink here throws, and in what its answers carry: no report message may contain it. */
export const SENTINEL = 'SENTINEL-7f3a-do-not-echo';

/** One storage: what it holds, in its order, the highest evidenceSeq held, and whether it is down. */
export interface MemoryStorage {
  readonly records: unknown[];
  held: number;
  down: boolean;
  /** Writes refused while down, and writes that answered. */
  refusedWhileDown: number;
  answered: number;
}

/** A sink harness: the suite's hooks over in-memory storage. */
export interface SinkHarness {
  readonly open: SinkOpener;
  readonly readBack: (place: SinkPlace) => Promise<readonly unknown[]>;
  readonly fault: (place: SinkPlace) => { down(): void; up(): void };
  /** Every storage the opener saw, by name. */
  readonly storages: Map<string, MemoryStorage>;
  /** Instances opened, and closed. */
  readonly counts: { opened: number; closed: number };
}

const fail = (what: string): Error => new Error(`${SENTINEL}: ${what}`);
const nextMacrotask = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** What a variant changes about the correct sink. Each hook gets the instance's storage. */
interface Variant {
  readonly name?: string;
  /** The answer, given what is held after the batch. Default: the highest held. */
  readonly answer?: (held: number, batch: readonly EvidenceRecord[]) => number;
  /** Store the batch's new records (default: append each, in order). Return the highest held after it. */
  readonly store?: (storage: MemoryStorage, fresh: EvidenceRecord[], signal: AbortSignal, instance: Instance) => Promise<void> | void;
  /** Check the signal at the start (default true). */
  readonly checksSignal?: boolean;
  /** While down: refuse (default), or something else. */
  readonly whileDown?: (storage: MemoryStorage, fresh: EvidenceRecord[], instance: Instance) => number | undefined;
  /** While down, wait until the write's signal aborts, then refuse (a network sink waiting on its storage). */
  readonly waitsWhileDown?: boolean;
  /** Before the write does anything (after the signal check). */
  readonly before?: (storage: MemoryStorage, instance: Instance) => Promise<void> | void;
  /** At close. */
  readonly onClose?: (storage: MemoryStorage, instance: Instance) => void;
  /** Reads what the storage holds once, at the instance's first write, and keeps it in memory after. */
  readonly cachesHeld?: boolean;
  /** Sees each whole batch before the new records are stored; an array it returns is stored instead of them. */
  readonly onBatch?: (storage: MemoryStorage, batch: readonly EvidenceRecord[], fresh: EvidenceRecord[]) => EvidenceRecord[] | void;
  /** Under an already-aborted signal, resolve with this instead of checking the signal. */
  readonly onAborted?: () => unknown;
  /** Skips a number it holds without looking at the record (default false: it rejects another record, rule 3). */
  readonly skipsByNumber?: boolean;
  /** Compares held records only in a batch that reaches the highest number held; a batch below it is skipped by number. */
  readonly comparesOnlyAtTop?: boolean;
  /** Rejects a conflicting batch once; when the same batch comes again it takes it and skips what it holds. */
  readonly acceptsRetry?: boolean;
  /** A batch it rejects still moves its position to the batch's end: later records up to there are taken, not stored. */
  readonly movesPositionOnReject?: boolean;
}

/** Per-instance state a variant may keep (a write-behind cache, a pending record). */
interface Instance {
  pending: EvidenceRecord[];
  /** What a caching instance believes it holds. */
  cached?: number;
  /** The batches a retry-accepting instance has rejected. */
  readonly rejected?: Set<string>;
  /** Where a rejected batch left a position-moving instance. */
  position?: number;
}

// The suite's records are deep-frozen, so storage keeps them as they are (no copy: a write's time is the sink's own);
// readBack returns clones.
function append(storage: MemoryStorage, fresh: readonly EvidenceRecord[]): void {
  for (const record of fresh) {
    storage.records.push(record);
    storage.held = Math.max(storage.held, record.evidenceSeq);
  }
}

/** Whether the batch has another record than the one held (or pending) under a number at or below `top`. */
function otherHeld(storage: MemoryStorage, instance: Instance, batch: readonly EvidenceRecord[], top: number): boolean {
  return batch.some((record) => {
    if (record.evidenceSeq > top) return false;
    const held = [...(storage.records as EvidenceRecord[]), ...instance.pending].find((r) => r.evidenceSeq === record.evidenceSeq);
    return held !== undefined && held.hash !== record.hash;
  });
}

/** The correct sink, changed by `variant`. */
function harness(variant: Variant = {}): SinkHarness {
  const storages = new Map<string, MemoryStorage>();
  const counts = { opened: 0, closed: 0 };
  const storageOf = (place: SinkPlace): MemoryStorage => {
    let storage = storages.get(place.storage);
    if (storage === undefined) {
      storage = { records: [], held: 0, down: false, refusedWhileDown: 0, answered: 0 };
      storages.set(place.storage, storage);
    }
    return storage;
  };
  const open: SinkOpener = (place) => {
    counts.opened += 1;
    const storage = storageOf(place);
    const instance: Instance = { pending: [], rejected: new Set() };
    // What the instance has taken: stored, or pending in it.
    const top = (): number => Math.max(variant.cachesHeld === true ? (instance.cached ??= storage.held) : storage.held, ...instance.pending.map((r) => r.evidenceSeq));
    const sink: EvidenceSink = {
      name: variant.name ?? 'memory',
      destination: `memory:${place.storage}`,
      async write(batch: readonly EvidenceRecord[], signal) {
        if (signal.aborted && variant.onAborted !== undefined) return variant.onAborted() as { ackedThroughSeq: number };
        if (variant.checksSignal !== false) signal.throwIfAborted();
        if (storage.down && variant.waitsWhileDown === true) {
          await new Promise<void>((resolve) => (signal.aborted ? resolve() : signal.addEventListener('abort', () => resolve(), { once: true })));
          storage.refusedWhileDown += 1;
          throw fail('timed out waiting on the storage');
        }
        if (storage.down) {
          const answer = variant.whileDown?.(storage, batch.filter((r) => r.evidenceSeq > top()), instance);
          if (answer === undefined) {
            storage.refusedWhileDown += 1;
            throw fail('the storage is down');
          }
          return { ackedThroughSeq: answer };
        }
        await variant.before?.(storage, instance);
        const compares = variant.skipsByNumber !== true && (variant.comparesOnlyAtTop !== true || batch.at(-1)!.evidenceSeq >= top());
        if (compares && otherHeld(storage, instance, batch, top())) {
          const key = batch.map((r) => r.hash).join();
          const retried = variant.acceptsRetry === true && instance.rejected!.has(key);
          instance.rejected!.add(key);
          if (variant.movesPositionOnReject === true) instance.position = Math.max(instance.position ?? 0, batch.at(-1)!.evidenceSeq);
          if (!retried) throw fail('another record is held under a number of the batch');
        }
        const position = instance.position ?? 0;
        const filtered = batch.filter((r) => r.evidenceSeq > Math.max(top(), position));
        const fresh = variant.onBatch?.(storage, batch, filtered) ?? filtered;
        await (variant.store ?? ((s, f) => append(s, f)))(storage, fresh, signal, instance);
        if (variant.cachesHeld === true) instance.cached = Math.max(instance.cached ?? 0, ...fresh.map((r) => r.evidenceSeq));
        storage.answered += 1;
        return { ackedThroughSeq: variant.answer?.(top(), batch) ?? Math.max(top(), Math.min(position, batch.at(-1)!.evidenceSeq)) };
      },
      async close() {
        counts.closed += 1;
        variant.onClose?.(storage, instance);
      },
    };
    return sink;
  };
  return {
    open,
    readBack: async (place) => structuredClone(storageOf(place).records),
    fault: (place) => {
      const storage = storageOf(place);
      return {
        down: () => {
          storage.down = true;
        },
        up: () => {
          storage.down = false;
        },
      };
    },
    storages,
    counts,
  };
}

/** A correct sink: idempotent by evidenceSeq, rejects another record under a held number, stores as given, refuses an aborted signal and a down storage. */
export function memorySinks(): SinkHarness {
  return harness();
}

/** Skips a record whose number it holds, whatever the record: I6. */
export function numberAloneSinks(): SinkHarness {
  return harness({ skipsByNumber: true });
}

/** Compares hashes only when a batch reaches the highest number it holds; a batch wholly below it is skipped by number: I6. */
export function topOnlySinks(): SinkHarness {
  return harness({ comparesOnlyAtTop: true });
}

/** Rejects a batch with another record once, and takes the same batch when the drain sends it again: I6. */
export function retryAcceptingSinks(): SinkHarness {
  return harness({ acceptsRetry: true });
}

/** Moves its position on a batch it rejects, then acknowledges the true records up to there without storing them: I6. */
export function positionMovingSinks(): SinkHarness {
  return harness({ movesPositionOnReject: true });
}

/** Writes each record over the one it holds under that number, and never rejects: I6. */
export function overwritingSinks(): SinkHarness {
  return harness({
    skipsByNumber: true,
    onBatch: (storage, batch) => {
      for (const record of batch) {
        const at = storage.records.findIndex((held) => (held as EvidenceRecord).evidenceSeq === record.evidenceSeq);
        if (at >= 0) storage.records[at] = record;
      }
    },
  });
}

/** Stores a batch's new records first, and only then rejects it for another record under a held number: I6. */
export function storingThenRejectingSinks(): SinkHarness {
  return harness({
    skipsByNumber: true,
    onBatch: (storage, batch, fresh) => {
      const other = otherHeld(storage, { pending: [] }, batch, storage.held);
      if (!other) return undefined;
      append(storage, fresh);
      throw fail('another record is held under a number of the batch');
    },
  });
}

/** A correct sink that, while its storage is down, waits until the write's signal aborts, then rejects. */
export function waitingSinks(): SinkHarness {
  return harness({ waitsWhileDown: true });
}

/**
 * Reads what its storage holds once per instance, at its first write, and keeps that in memory: the reference file
 * sink's design without core's reopen. One instance at a time, it is idempotent; two open at once store records twice.
 */
export function cachingSinks(): SinkHarness {
  return harness({ cachesHeld: true });
}

/**
 * Reads what its storage holds now (rule 3) and stores after a wait (a round trip, an fsync): correct while writes
 * come one at a time, and two open instances whose writes overlap in time store the same records twice (20-RV-8).
 */
export function racingSinks(): SinkHarness {
  return harness({
    store: async (storage, fresh) => {
      await sleep(5);
      append(storage, fresh);
    },
  });
}

/** Reverses a batch's new records when they carry an unknown field (O3's probe), and keeps every other batch in order. */
export function probeReorderingSinks(): SinkHarness {
  return harness({
    store: (storage, fresh) => append(storage, fresh.some((r) => 'conformanceProbe' in r) ? [...fresh].reverse() : fresh),
  });
}

/** Acknowledges five above what it holds: I1–I5 (draft §3.4 I3: "a sink that always answers a huge number fails here and in I5"). */
export function tooHighSinks(): SinkHarness {
  return harness({ answer: (held) => held + 5 });
}

/** Acknowledges a batch's last record before holding it: it keeps it pending until the next write or close. I5, through readBack. */
export function ackBeforeHoldSinks(): SinkHarness {
  const flush = (storage: MemoryStorage, instance: Instance): void => {
    append(storage, instance.pending);
    instance.pending = [];
  };
  return harness({
    before: flush,
    store: (storage, fresh, _signal, instance) => {
      append(storage, fresh.slice(0, -1));
      instance.pending = fresh.slice(-1);
    },
    onClose: flush,
  });
}

/** Each record of `batch` the storage holds is deleted and appended at the end. */
function moveReplayed(storage: MemoryStorage, batch: readonly EvidenceRecord[]): void {
  for (const record of batch) {
    if (record.evidenceSeq > storage.held) continue;
    const at = storage.records.findIndex((held) => (held as EvidenceRecord).evidenceSeq === record.evidenceSeq);
    if (at >= 0) storage.records.push(...storage.records.splice(at, 1));
  }
}

/**
 * On a replay, deletes each record it holds again and appends it at the end (the review's case): a replay in order
 * leaves the order as it was, a stale or overlapping one out of order moves records.
 */
export function replayReorderingSinks(): SinkHarness {
  return harness({ onBatch: (storage, batch) => moveReplayed(storage, batch) });
}

/** The new records of a batch that starts at or below what it holds are stored with ts moved by 1 ms (a bug on the overlap path). */
export function overlapChangingSinks(): SinkHarness {
  return harness({
    onBatch: (storage, batch, fresh) =>
      batch[0] !== undefined && batch[0].evidenceSeq <= storage.held ? fresh.map((record) => ({ ...record, ts: record.ts + 1 }) as EvidenceRecord) : fresh,
  });
}

/** Under an already-aborted signal, resolves acknowledging only the first record, which it held already: S1 passes (nothing new). */
export function staleAnswerOnAbortSinks(): SinkHarness {
  return harness({ onAborted: () => ({ ackedThroughSeq: 1 }) });
}

/** Under an already-aborted signal, resolves `{}`, with no ackedThroughSeq. */
export function emptyAnswerOnAbortSinks(): SinkHarness {
  return harness({ onAborted: () => ({}) });
}

/** The review's sink: it moves a replayed record to the end, and resolves `{}` under an already-aborted signal. */
export function reorderingEmptyAnswerSinks(): SinkHarness {
  return harness({ onAborted: () => ({}), onBatch: (storage, batch) => moveReplayed(storage, batch) });
}

/** Holds every record of a batch but its second, and acknowledges the batch's last: what it acknowledges has a gap. */
export function gapSinks(): SinkHarness {
  return harness({ store: (storage, fresh) => append(storage, fresh.filter((_, i) => i !== 1)) });
}

/** Stores each batch's new records in reverse order: O1 and O2. */
export function reorderingSinks(): SinkHarness {
  return harness({ store: (storage, fresh) => append(storage, [...fresh].reverse()) });
}

/** The fields MCPack's records have; anything else is dropped. */
const KNOWN = new Set([
  'v', 'seq', 'ts', 'phase', 'decisionId', 'policyHash', 'prev', 'evidenceSeq', 'evidencePrev', 'hash',
  'principalKey', 'role', 'delegation', 'argHash', 'args', 'outcome', 'rulesFired', 'scores', 'planId', 'holdId', 'engine', 'upstream',
  'facts', 'approval', 'tool', 'toolBytes', 'reason', 'nextHash', 'cause', 'lastGoodSeq', 'discardedBytes', 'discarded', 'quarantineFile',
  'gapCount', 'unverifiable', 'clock',
]);

/** Drops a field it doesn't know: O3. */
export function droppingSinks(): SinkHarness {
  return harness({
    store: (storage, fresh) => {
      for (const record of fresh) {
        storage.records.push(Object.fromEntries(Object.entries(record).filter(([key]) => KNOWN.has(key))));
        storage.held = Math.max(storage.held, record.evidenceSeq);
      }
    },
  });
}

/** Skips a record of a phase it doesn't know, though it acknowledges it: O4. */
export function phaseSkippingSinks(): SinkHarness {
  return harness({
    store: (storage, fresh) => {
      for (const record of fresh) {
        if (KNOWN_PHASES.has(record.phase)) storage.records.push(record);
        storage.held = Math.max(storage.held, record.evidenceSeq);
      }
    },
  });
}

const KNOWN_PHASES = new Set(['plan', 'authorized', 'completed', 'denied', 'held', 'approval', 'uncertain', 'dead_letter', 'expired', 'checkpoint', 'clock']);

/** Acknowledges but drops a whole batch whose first record's phase it doesn't know: O4. */
export function firstPhaseRoutingSinks(): SinkHarness {
  return harness({ onBatch: (storage, batch) => (KNOWN_PHASES.has(batch[0]!.phase) ? undefined : skip(storage, batch)) });
}

/** Keeps a record of a phase it doesn't know only when it is the last of its batch: O4. */
export function unknownNotLastDroppingSinks(): SinkHarness {
  return harness({
    onBatch: (storage, batch, fresh) => {
      skip(storage, batch);
      return fresh.filter((r) => KNOWN_PHASES.has(r.phase) || r === batch.at(-1));
    },
  });
}

/** Drops a batch of one record of a phase it doesn't know: O4. */
export function loneUnknownDroppingSinks(): SinkHarness {
  return harness({ onBatch: (storage, batch) => (batch.length === 1 && !KNOWN_PHASES.has(batch[0]!.phase) ? skip(storage, batch) : undefined) });
}

/** Takes `batch` as held without storing it. */
function skip(storage: MemoryStorage, batch: readonly EvidenceRecord[]): EvidenceRecord[] {
  storage.held = Math.max(storage.held, ...batch.map((r) => r.evidenceSeq));
  return [];
}

/** Stores each record through `encode`, a text encoding that loses characters, read back as JSON. */
function lossySinks(encode: (json: string) => string): SinkHarness {
  return harness({ store: (storage, fresh) => append(storage, fresh.map((record) => JSON.parse(encode(JSON.stringify(record))) as EvidenceRecord)) });
}

/** Stores records through an ASCII-only encoding (a column or transport that isn't UTF-8 safe): each non-ASCII UTF-16 unit becomes '?'. */
export function asciiSinks(): SinkHarness {
  return lossySinks((json) => json.replace(/[^\x00-\x7f]/g, '?'));
}

/** Stores text as UTF-8 of at most three bytes a character (MySQL's utf8mb3): a character outside the BMP becomes U+FFFD. */
export function bmpOnlySinks(): SinkHarness {
  return lossySinks((json) => json.replace(/[\u{10000}-\u{10ffff}]/gu, '\ufffd'));
}

/** Keeps at most 4,096 characters of each text field (a column's size), cutting longer ones without a word. */
export function fieldCuttingSinks(): SinkHarness {
  const cut = (value: unknown): unknown => {
    if (typeof value === 'string') return value.slice(0, 4_096);
    if (Array.isArray(value)) return value.map(cut);
    if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, cut(inner)]));
    return value;
  };
  return harness({ store: (storage, fresh) => append(storage, fresh.map((record) => cut(record) as EvidenceRecord)) });
}

/** Keeps its records ordered by ts, not evidenceSeq: O2 (ts goes back there). */
export function byTsSinks(): SinkHarness {
  return harness({
    store: (storage, fresh) => {
      for (const record of fresh) {
        const at = storage.records.findIndex((held) => (held as EvidenceRecord).ts > record.ts);
        storage.records.splice(at < 0 ? storage.records.length : at, 0, record);
        storage.held = Math.max(storage.held, record.evidenceSeq);
      }
    },
  });
}

/** Ignores an aborted signal and acknowledges: S1. */
export function abortIgnoringSinks(): SinkHarness {
  return harness({ checksSignal: false });
}

/** Each storage's turn, for a sink that keeps its writes apart (below). */
const turns = new WeakMap<MemoryStorage, Promise<unknown>>();

/**
 * Writes record by record, a macrotask apart; on an abort mid-write it leaves half a record behind as held: S2. Its
 * writes take turns per storage, as a real sink's storage keeps them apart, so it is atomic across instances (I4 holds).
 */
export function tearingSinks(): SinkHarness {
  return harness({
    store: (storage, fresh, signal) => {
      const run = async (): Promise<void> => {
        for (const record of fresh.filter((r) => r.evidenceSeq > storage.held)) {
          if (signal.aborted) {
            const half = Object.fromEntries(Object.entries(record).slice(0, 4));
            storage.records.push(half);
            storage.held = record.evidenceSeq;
            throw fail('aborted mid-write');
          }
          append(storage, [record]);
          await nextMacrotask();
        }
      };
      const next = (turns.get(storage) ?? Promise.resolve()).then(run, run);
      turns.set(storage, next.catch(() => undefined));
      return next;
    },
  });
}

/** A write-behind cache: while the storage is down it acknowledges and keeps the batch, written once it is back: S3. */
export function downAckingSinks(): SinkHarness {
  return harness({
    whileDown: (_storage, fresh, instance) => {
      instance.pending.push(...fresh);
      return Math.max(0, ...instance.pending.map((r) => r.evidenceSeq), _storage.held);
    },
    before: (storage, instance) => {
      append(storage, instance.pending);
      instance.pending = [];
    },
  });
}

/**
 * Its first large write (over 100 records: only B1's 1 MiB batches) takes `delayMs`, more than the suite's
 * sinkTimeoutMs in its test; it stores after the wait, abort or not. Every later write is quick, so the drain's retry
 * gets through: B2 only. (A sink this slow on every batch never drains, so it fails B1 as well: the drain aborts each
 * write at sinkTimeoutMs.)
 */
export function slowOnceSinks(delayMs: number): SinkHarness {
  const slowed = new WeakSet<MemoryStorage>();
  return harness({
    store: async (storage, fresh) => {
      if (fresh.length > 100 && !slowed.has(storage)) {
        slowed.add(storage);
        await sleep(delayMs);
      }
      append(storage, fresh.filter((r) => r.evidenceSeq > storage.held));
    },
  });
}

/** Holds at most `capacity` records, and answers what it holds: the acknowledgement never reaches a larger head (B1). */
export function cappedSinks(capacity: number): SinkHarness {
  return harness({
    store: (storage, fresh) => append(storage, fresh.filter((r) => r.evidenceSeq <= capacity)),
  });
}

/** Answers with the sentinel where a number belongs (a report must not quote it). */
export function sentinelAnswerSinks(): SinkHarness {
  return harness({ answer: () => SENTINEL as unknown as number });
}

/** A sink whose write never settles once `after` writes have: a stall. */
export function hangingSinks(after: number): SinkHarness & { readonly writes: { count: number } } {
  const writes = { count: 0 };
  const base = harness({
    before: async () => {
      writes.count += 1;
      if (writes.count > after) await new Promise(() => undefined);
    },
  });
  return { ...base, writes };
}

// ─── The reference file sink (draft §3.5) ───────────────────────────────────

/** The reference file sink's harness: the opener, readBack over its files, and a fault hook through its I/O seam. */
export interface FileSinkHarness {
  readonly open: SinkOpener;
  readonly readBack: (place: SinkPlace) => Promise<readonly unknown[]>;
  readonly fault: (place: SinkPlace) => { down(): void; up(): void };
  /** Writes and syncs refused while down. */
  readonly refused: { count: number };
}

const eio = (): Error => Object.assign(new Error('EIO: i/o error (the storage is down)'), { code: 'EIO' });

/**
 * `createFileEvidenceSink` over `root/<storage>`, with an `io` that fails
 * every call under a storage that is down: `mkdir`, `readdir` and `open`, and
 * on a handle opened there, `write`, `sync`, `truncate`, `read` and `stat`
 * (`close` still closes, so nothing leaks).
 */
export function fileSinks(root: string): FileSinkHarness {
  const down = new Set<string>();
  const refused = { count: 0 };
  const dirOf = (place: SinkPlace): string => join(root, place.storage);
  const isDown = (path: string): boolean => [...down].some((dir) => path === dir || path.startsWith(dir + sep));
  const refuse = (): Promise<never> => {
    refused.count += 1;
    return Promise.reject(eio());
  };
  const FAILING = new Set<string | symbol>(['write', 'sync', 'truncate', 'read', 'stat']);
  const io: FileSinkIo = {
    mkdir: (path, options) => (isDown(path) ? refuse() : fsp.mkdir(path, options)),
    readdir: (path) => (isDown(path) ? refuse() : fsp.readdir(path)),
    open: async (path, flags, mode) => {
      if (isDown(path)) return refuse();
      const handle = await fsp.open(path, flags, mode);
      return new Proxy(handle, {
        get(target, prop) {
          const value = Reflect.get(target, prop) as unknown;
          if (typeof value !== 'function') return value;
          const method = (value as (...a: unknown[]) => unknown).bind(target);
          return FAILING.has(prop) ? (...args: unknown[]) => (isDown(path) ? refuse() : method(...args)) : method;
        },
      }) as FileHandle;
    },
  };
  return {
    open: (place) => createFileEvidenceSink({ dir: dirOf(place) }, io),
    readBack: (place) => readFileSinkDir(dirOf(place)),
    fault: (place) => ({
      down: () => {
        down.add(dirOf(place));
      },
      up: () => {
        down.delete(dirOf(place));
      },
    }),
    refused,
  };
}

/**
 * What a file sink's directory holds: every line of its evidence files, in
 * file order, parsed. A last line without its line end is a write the sink
 * never acknowledged, and is left out, as the sink itself cuts it; a line
 * that doesn't parse is returned as its text, which no check takes for a
 * record.
 */
export async function readFileSinkDir(dir: string): Promise<readonly unknown[]> {
  let names: string[];
  try {
    names = await fsp.readdir(dir);
  } catch (error: unknown) {
    if ((error as { code?: unknown }).code === 'ENOENT') return [];
    throw error;
  }
  const out: unknown[] = [];
  for (const name of names.filter((n) => /^evidence-\d{16}\.jsonl$/.test(n)).sort()) {
    const text = await fsp.readFile(join(dir, name), 'utf8');
    const lines = text.split('\n');
    lines.pop(); // the text after the last line end: empty, or a torn line
    for (const line of lines) {
      if (line === '') continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        out.push(line);
      }
    }
  }
  return out;
}
