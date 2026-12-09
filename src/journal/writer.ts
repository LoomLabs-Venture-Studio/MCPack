/**
 * The journal writer of one copy: one ordered queue and one flush in flight
 * (ADR-001 §4.4; ADR-002 §3 steps 1–2; D-19-10; plan 19-07).
 *
 * - **Group commit.** Every queued batch waits for the next flush; a flush
 *   takes the queue, writes it as one journal batch and `fsync`s once. The
 *   next flush starts as soon as the last `fsync` returns, so batches queued
 *   during a flush share the next one.
 * - **`durable: false` batches** (post-dispatch records) never start a flush:
 *   they ride the next durable one, or an idle timer ({@link IDLE_FLUSH_MS})
 *   flushes them.
 * - **Decisions first** (red team RT-15). A batch that decides (an approver
 *   decision, a dead-letter action, the sweep's expiry) moves ahead of
 *   queued admissions, but never ahead of a batch it shares a key with, and
 *   decisions keep their own order: a batch is validated against the queued
 *   batches before it, so moving it past one it read would break its
 *   `expect` versions.
 * - **One journal batch per flush.** A flush takes as much of the queue as
 *   fits one batch (65,535 records, 4 MiB of payload; the rest waits for the
 *   next flush), so a crash can leave at most one torn batch, at the end
 *   (ADR-001 §4.5): two batches written before one `fsync` could persist out
 *   of order.
 * - **Each flush:** take the write lock (a plain retry until 19-08 adds the
 *   wait strategy T-M9 picks; {@link LockProvider} is the seam), stamp the
 *   gate's time, refuse batches whose `notAfter` it reached (and the queued
 *   batches that read their writes: the cascade), seal (seqs, both chains;
 *   19-04), append through `FileOps`, `fsync`, release.
 * - **The failed state.** Any write or `fsync` error fails the batch, every
 *   queued batch and every later one, and the copy **keeps the write lock**
 *   (ADR-001 §4.4, QA M3): no copy may append behind bytes whose writer never
 *   confirmed them. Leaving it means a restart with recovery.
 *
 * The writer knows records, not state: what a batch means to the state view
 * is the store's ({@link WriterEntry.done}).
 *
 * @since v2.0 (Phase 19)
 */
import type { GateClock } from '../state/memory-store.js';
import { type JournalChain, type PreparedRecord } from './chain.js';
import type { FileOps } from './fileops.js';
import {
  encodeBatch,
  encodeRecord,
  FRAME_PREFIX_BYTES,
  MAX_PAYLOAD_BYTES,
  MAX_RECORDS,
  type JournalRecord,
} from './format.js';
import type { LockProvider } from './locks.js';

/** How long `durable: false` records wait for a durable batch before a flush of their own (ADR-002 §3 step 1). @since v2.0 (Phase 19) */
export const IDLE_FLUSH_MS = 20;

/** The write lock's plain retry interval, until 19-08's wait strategy. @since v2.0 (Phase 19) */
export const WRITE_LOCK_RETRY_MS = 1;

/**
 * An upper bound on what chaining adds to a record's canonical body: `seq`,
 * `prev`, `hash` and, for evidence, `evidenceSeq` and `evidencePrev` (sha512
 * digests are 135 characters), plus the envelope and the frame prefix.
 *
 * @since v2.0 (Phase 19)
 */
export const CHAIN_OVERHEAD_BYTES = 512;

/**
 * What a flush did with a queued batch: its records were written and
 * `fsync`ed (`done`), or it failed (`fail`) with a conflict (its `notAfter`,
 * a batch it read failed, or a writer error before anything was written) or
 * with the journal's failure.
 *
 * @since v2.0 (Phase 19)
 */
export type EntryFailure =
  | { readonly kind: 'conflict'; readonly conflict: string }
  | { readonly kind: 'failed'; readonly error: unknown };

/**
 * Where a written record is: the batch's byte offset and its frame index.
 *
 * @since v2.0 (Phase 19)
 */
export interface WrittenAt {
  readonly batchOffset: number;
  /** The frame index of the entry's first record in the batch. */
  readonly firstIndex: number;
  /** The batch header's time. */
  readonly time: number;
}

/**
 * One queued `CommitBatch`, as the writer sees it.
 *
 * @since v2.0 (Phase 19)
 */
export interface WriterEntry {
  /** Its records, prepared (body digests computed) before the lock. */
  readonly records: readonly PreparedRecord[];
  /** Every key it reads (`expect`) or writes: what a later batch may depend on. */
  readonly keys: ReadonlySet<string>;
  /** False: a post-dispatch batch that starts no flush. */
  readonly durable: boolean;
  /** An approver decision, a dead-letter action or the sweep's expiry: written ahead of admissions (RT-15). */
  readonly decides: boolean;
  readonly notAfter: number | undefined;
  /** An upper bound on its payload bytes. */
  readonly bytes: number;
  /** Its records were written and `fsync`ed. */
  done(records: readonly JournalRecord[], at: WrittenAt): void;
  fail(failure: EntryFailure): void;
}

/**
 * What the writer measured, for `metrics().journal` (§8).
 *
 * @since v2.0 (Phase 19)
 */
export interface WriterObserver {
  /** One flush: its lock wait and the time from the first byte written to the `fsync`'s return, in ms. */
  flushed(lockWaitMs: number, flushMs: number): void;
}

/** @since v2.0 (Phase 19) */
export interface JournalWriterOptions {
  readonly fd: number;
  readonly fileOps: FileOps;
  readonly locks: LockProvider;
  readonly chain: JournalChain;
  /** This copy's writer number, in every batch header. */
  readonly writer: number;
  /** Where the next batch goes: the journal's length. */
  readonly offset: number;
  /** The gate's time, stamped in every header (D-19-18). */
  readonly clock: GateClock;
  readonly idleFlushMs?: number;
  readonly lockRetryMs?: number;
  /** A millisecond clock for the measurements; default `performance.now`. */
  readonly timer?: () => number;
  readonly observer?: WriterObserver;
}

/** Whether two key sets share a key; the shared key, or undefined. */
function sharedKey(a: ReadonlySet<string>, b: ReadonlySet<string>): string | undefined {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const key of small) if (large.has(key)) return key;
  return undefined;
}

/**
 * The queue in write order: each decision placed right after the last
 * decision or the last batch it shares a key with, whichever is later;
 * everything else in queue order (RT-15).
 *
 * @since v2.0 (Phase 19)
 */
export function decisionsFirst<T extends Pick<WriterEntry, 'decides' | 'keys'>>(queue: readonly T[]): T[] {
  const out: T[] = [];
  for (const entry of queue) {
    if (!entry.decides) {
      out.push(entry);
      continue;
    }
    let at = 0;
    for (let i = out.length - 1; i >= 0; i -= 1) {
      const before = out[i]!;
      if (before.decides || sharedKey(before.keys, entry.keys) !== undefined) {
        at = i + 1;
        break;
      }
    }
    out.splice(at, 0, entry);
  }
  return out;
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The writer of one copy (module comment).
 *
 * @since v2.0 (Phase 19)
 */
export class JournalWriter {
  readonly #o: JournalWriterOptions;
  readonly #idleMs: number;
  readonly #retryMs: number;
  readonly #timer: () => number;
  #chain: JournalChain;
  #offset: number;
  #queue: WriterEntry[] = [];
  #flushing: Promise<void> | null = null;
  #idle: ReturnType<typeof setTimeout> | undefined;
  #failure: { readonly error: unknown } | null = null;
  #stopped = false;

  constructor(options: JournalWriterOptions) {
    this.#o = options;
    this.#chain = options.chain;
    this.#offset = options.offset;
    this.#idleMs = options.idleFlushMs ?? IDLE_FLUSH_MS;
    this.#retryMs = options.lockRetryMs ?? WRITE_LOCK_RETRY_MS;
    this.#timer = options.timer ?? (() => performance.now());
  }

  /** The chain after the last batch written. */
  get chain(): JournalChain {
    return this.#chain;
  }

  /** The journal's length: where the next batch goes. */
  get offset(): number {
    return this.#offset;
  }

  /** The error that put the copy in the failed state, or null. */
  get failure(): { readonly error: unknown } | null {
    return this.#failure;
  }

  /** Queue a batch. In the failed state it fails at once. */
  enqueue(entry: WriterEntry): void {
    if (this.#failure !== null) {
      entry.fail({ kind: 'failed', error: this.#failure.error });
      return;
    }
    this.#queue.push(entry);
    this.#schedule();
  }

  /**
   * Fail the queued batches that share a key with `keys` (and, in turn, those
   * that share a key with them) with a version conflict: the batches they
   * read never reached the disk (D-19-09's cascade).
   */
  cascade(keys: ReadonlySet<string>): void {
    const gone = new Set(keys);
    const kept: WriterEntry[] = [];
    for (const entry of this.#queue) {
      const shared = sharedKey(entry.keys, gone);
      if (shared === undefined) {
        kept.push(entry);
        continue;
      }
      for (const key of entry.keys) gone.add(key);
      entry.fail({ kind: 'conflict', conflict: `version:${shared}` });
    }
    this.#queue = kept;
  }

  /**
   * Write `entries` now as one batch, with the write lock already held by the
   * caller (startup, under the lock recovery took). Resolves once they are
   * written and `fsync`ed or failed.
   */
  async writeLocked(entries: readonly WriterEntry[]): Promise<void> {
    await this.#write(entries);
  }

  /**
   * Flush everything queued, `durable: false` batches included, and stop:
   * later batches fail. Resolves once the last flush is done.
   */
  async drain(): Promise<void> {
    clearTimeout(this.#idle);
    this.#idle = undefined;
    while (this.#flushing !== null || (this.#queue.length > 0 && this.#failure === null)) {
      await (this.#flushing ?? this.#flush(true));
    }
    this.#stopped = true;
  }

  #schedule(): void {
    if (this.#flushing !== null || this.#failure !== null || this.#queue.length === 0) return;
    if (this.#queue.some((entry) => entry.durable)) {
      clearTimeout(this.#idle);
      this.#idle = undefined;
      void this.#flush(false);
      return;
    }
    if (this.#idle === undefined) {
      this.#idle = setTimeout(() => {
        this.#idle = undefined;
        if (this.#flushing === null && this.#queue.length > 0 && this.#failure === null) void this.#flush(true);
      }, this.#idleMs);
      this.#idle.unref();
    }
  }

  /** Flush while durable batches wait (or once, for `all`); one flush in flight. */
  #flush(all: boolean): Promise<void> {
    const run = async (): Promise<void> => {
      let first = true;
      while (this.#failure === null && this.#queue.length > 0 && (first || all || this.#queue.some((entry) => entry.durable))) {
        first = false;
        const waitStart = this.#timer();
        await this.#lock();
        const lockWait = this.#timer() - waitStart;
        const flushStart = this.#timer();
        try {
          // Taken under the lock, so batches queued while it waited ride this flush.
          await this.#write(this.#take());
        } finally {
          // The failed state keeps the lock (ADR-001 §4.4, QA M3).
          if (this.#failure === null) this.#o.locks.release('write');
        }
        if (this.#failure === null) this.#o.observer?.flushed(lockWait, this.#timer() - flushStart);
      }
    };
    const flushing = run().finally(() => {
      this.#flushing = null;
      if (!this.#stopped) this.#schedule();
    });
    this.#flushing = flushing;
    return flushing;
  }

  /**
   * The write lock, retried until free. With one copy (19-07) only this
   * copy's own flushes take it; 19-08's wait strategy replaces the retry.
   */
  async #lock(): Promise<void> {
    while (!this.#o.locks.tryExclusive('write')) await delay(this.#retryMs);
  }

  /** The next flush's batches: decisions first, as many as fit one journal batch; at least one. */
  #take(): WriterEntry[] {
    const ordered = decisionsFirst(this.#queue);
    let records = 0;
    let bytes = 0;
    let n = 0;
    for (const entry of ordered) {
      if (n > 0 && (records + entry.records.length > MAX_RECORDS || bytes + entry.bytes > MAX_PAYLOAD_BYTES)) break;
      records += entry.records.length;
      bytes += entry.bytes;
      n += 1;
    }
    this.#queue = ordered.slice(n);
    return ordered.slice(0, n);
  }

  /** Under the write lock: stamp, refuse what expired, seal, append, `fsync`. */
  async #write(take: readonly WriterEntry[]): Promise<void> {
    const time = this.#o.clock.now();
    const live: WriterEntry[] = [];
    const gone = new Set<string>();
    for (const entry of take) {
      if (entry.notAfter !== undefined && time >= entry.notAfter) {
        for (const key of entry.keys) gone.add(key);
        entry.fail({ kind: 'conflict', conflict: 'notAfter' });
        continue;
      }
      const shared = gone.size === 0 ? undefined : sharedKey(entry.keys, gone);
      if (shared !== undefined) {
        for (const key of entry.keys) gone.add(key);
        entry.fail({ kind: 'conflict', conflict: `version:${shared}` });
        continue;
      }
      live.push(entry);
    }
    if (gone.size > 0) this.cascade(gone);
    if (live.length === 0) return;

    let built = this.#build(live, time);
    if (built === undefined) {
      // A record the journal would refuse got past the store's checks. Find the batches it refuses, one at a
      // time; they fail (nothing of theirs is written), and so do the batches that read them.
      const kept: WriterEntry[] = [];
      const refused = new Set<string>();
      for (const entry of live) {
        const shared = refused.size === 0 ? undefined : sharedKey(entry.keys, refused);
        if (shared === undefined && this.#build([...kept, entry], time) !== undefined) {
          kept.push(entry);
          continue;
        }
        for (const key of entry.keys) refused.add(key);
        entry.fail({ kind: 'conflict', conflict: shared === undefined ? 'record_invalid' : `version:${shared}` });
      }
      this.cascade(refused);
      live.splice(0, live.length, ...kept);
      if (live.length === 0) return;
      built = this.#build(live, time)!;
    }
    const { records, next, bytes } = built;

    try {
      await this.#o.fileOps.appendAt(this.#o.fd, bytes, this.#offset);
      await this.#o.fileOps.fsync(this.#o.fd);
    } catch (error: unknown) {
      this.#enterFailed(error, live);
      return;
    }
    const batchOffset = this.#offset;
    this.#chain = next;
    this.#offset += bytes.length;
    let index = 0;
    for (const entry of live) {
      const n = entry.records.length;
      entry.done(records.slice(index, index + n), { batchOffset, firstIndex: index, time });
      index += n;
    }
  }

  /** The batch `entries` make at `time`: sealed and encoded, or undefined when the journal would refuse it. */
  #build(
    entries: readonly WriterEntry[],
    time: number,
  ): { readonly records: readonly JournalRecord[]; readonly next: JournalChain; readonly bytes: Uint8Array } | undefined {
    try {
      const sealed = this.#chain.seal(
        entries.flatMap((entry) => entry.records),
        { time, writer: this.#o.writer },
      );
      const frames = sealed.records.map((record) => encodeRecord(record));
      const bytes = encodeBatch({ writer: this.#o.writer, firstSeq: this.#chain.headSeq + 1, time, frames });
      return { records: sealed.records, next: sealed.next, bytes };
    } catch {
      return undefined;
    }
  }

  /** The failed state: this flush's batches, every queued one and every later one fail; the lock is kept. */
  #enterFailed(error: unknown, live: readonly WriterEntry[]): void {
    this.#failure = { error };
    clearTimeout(this.#idle);
    this.#idle = undefined;
    const queued = this.#queue;
    this.#queue = [];
    for (const entry of [...live, ...queued]) entry.fail({ kind: 'failed', error });
  }
}

/**
 * An upper bound on a prepared record's frame: its canonical body plus what
 * chaining adds ({@link CHAIN_OVERHEAD_BYTES}).
 *
 * @since v2.0 (Phase 19)
 */
export function frameBound(bodyBytes: number): number {
  return bodyBytes + CHAIN_OVERHEAD_BYTES + FRAME_PREFIX_BYTES;
}
