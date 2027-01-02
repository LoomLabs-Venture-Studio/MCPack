/**
 * The journal writer of one copy: one ordered queue and one flush in flight
 * (ADR-001 §4.4, §4.7; ADR-002 §3 steps 1–2; D-19-09, D-19-10; plans 19-07,
 * 19-08).
 *
 * - **Group commit.** Every queued batch waits for the next flush; a flush
 *   takes the queue, writes it as one journal batch and `fsync`s once. The
 *   next flush starts as soon as the last `fsync` returns, so batches queued
 *   during a flush share the next one.
 * - **Turns.** An exclusive section ({@link JournalWriter.exclusive}:
 *   compaction, the deletion of `journal.kept`) gets the turn after the batch
 *   in flight, however much is queued. Several wait in the order they were
 *   asked for; what is queued when one ends gets one flush before the next.
 *   Neither side can hold the other up.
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
 * - **Each flush** (19-08): take the write lock with the wait strategy
 *   ({@link WriteLock}; after yielding one handoff window when another copy
 *   waits, the fairness rule), catch up on other copies' batches
 *   ({@link JournalWriterOptions.beforeWrite}: the store validates and
 *   applies them, and fails the queued batches they made stale), take the
 *   queue, stamp the gate's time (after catch-up observed every header, so
 *   header times never go down, D-19-18), refuse batches whose `notAfter` it
 *   reached (and the queued batches that read their writes: the cascade),
 *   seal (seqs, both chains; 19-04), append through `FileOps`, `fsync`,
 *   release.
 * - **The failed state.** Any write or `fsync` error, or a catch-up that
 *   refuses the journal, fails the batch, every queued batch and every later
 *   one, and the copy **keeps the write lock** (ADR-001 §4.4, QA M3): no copy
 *   may append behind bytes whose writer never confirmed them. A failure found
 *   without the lock (a fresh read) takes the lock and keeps it
 *   ({@link JournalWriter.failFrom}). Leaving it means a restart with
 *   recovery.
 *
 * The writer knows records, not state: what a batch means to the state view
 * is the store's ({@link WriterEntry.done}).
 *
 * @since v2.0 (Phase 19)
 */
import type { GateClock } from '../state/memory-store.js';
import type { JournalChain, PreparedRecord } from './chain.js';
import type { JournalCursor } from './catch-up.js';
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
import { inProcessWriteLock, yieldHandoff } from './wait.js';
import type { WriteLock } from './wait.js';

/** How long `durable: false` records wait for a durable batch before a flush of their own (ADR-002 §3 step 1). @since v2.0 (Phase 19) */
export const IDLE_FLUSH_MS = 20;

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
 * a batch it read failed, another copy's batch made it stale, or a writer
 * error before anything was written) or with the journal's failure.
 * `crossCopy` marks a conflict another copy's batch caused (19-08), counted
 * as `metrics().journal.conflicts.crossCopy`.
 *
 * @since v2.0 (Phase 19)
 */
export type EntryFailure =
  | { readonly kind: 'conflict'; readonly conflict: string; readonly crossCopy?: boolean }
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
  /**
   * The generation fence stops it (`isFencedBatch`, judged when it was queued): once the copy is superseded under
   * the lock, it fails `superseded` and nothing of it is written (21A-04). Absent: not fenced.
   */
  readonly fenced?: boolean;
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
  /** One flush: its lock wait (the fairness yield included) and its hold (from taking the lock to releasing it), in ms. */
  flushed(lockWaitMs: number, flushMs: number): void;
  /**
   * One exclusive section ({@link JournalWriter.exclusive}: 19-15's compaction), which holds the lock as a flush
   * does but is no flush: its lock wait and its hold, in ms.
   */
  exclusive?(lockWaitMs: number, holdMs: number): void;
  /**
   * A flush's or an exclusive section's moments on the writer's clock: ready to wait, the lock taken, the lock
   * released (tests, MC-5).
   */
  stamped?(waitStart: number, acquired: number, released: number, kind: 'flush' | 'exclusive'): void;
}

/** @since v2.0 (Phase 19) */
export interface JournalWriterOptions {
  readonly fileOps: FileOps;
  /** The journal file as this copy follows it (19-08), shared with catch-up. */
  readonly cursor?: JournalCursor;
  /** 19-07's form, without a cursor: the descriptor, where the next batch goes, and the chain before it. */
  readonly fd?: number;
  readonly offset?: number;
  readonly chain?: JournalChain;
  /** The write lock, with the wait strategy (19-08). */
  readonly lock?: WriteLock;
  /** 19-07's form: the try-locks, polled in process ({@link inProcessWriteLock}). */
  readonly locks?: LockProvider;
  /** This copy's writer number, in every batch header. */
  readonly writer: number;
  /** The gate's time, stamped in every header (D-19-18). */
  readonly clock: GateClock;
  readonly idleFlushMs?: number;
  /** A millisecond clock for the measurements; default `performance.now`. */
  readonly timer?: () => number;
  readonly observer?: WriterObserver;
  /**
   * Under the write lock, before each flush takes the queue (19-08: catch-up).
   * Resolves with records to write first in the batch (a repaired tail's
   * `gap`). Throwing enters the failed state, keeping the lock.
   */
  readonly beforeWrite?: () => Promise<readonly PreparedRecord[]>;
  /**
   * Whether the copy has learnt of a newer configuration generation (21A-04), asked under the lock right after
   * {@link beforeWrite}'s catch-up: every queued entry that is {@link WriterEntry.fenced} then fails `superseded`.
   */
  readonly superseded?: () => boolean;
  /** A batch's `fsync` succeeded, so every byte before the cursor is on disk, other copies' batches included (Phase 22). */
  readonly onFlushed?: () => void;
  /** The copy entered the failed state (once): nothing more is written until a restart. */
  readonly onFailed?: () => void;
  /** The records {@link beforeWrite} asked for were written. */
  readonly onPrepended?: (records: readonly JournalRecord[], at: WrittenAt) => void;
  /**
   * Whether another copy is active (19-08: catch-up applied one of its
   * batches lately). With {@link WriteLock.contended}, it makes a copy that
   * wants the lock again right after releasing it yield one handoff window:
   * a busy copy's own tries rarely meet a busy lock, so they alone can't tell
   * it that an idle copy waits.
   */
  readonly othersActive?: () => boolean;
  /**
   * Before each flush asks for the lock (19-08): a fresh catch-up, without
   * the lock, of what other copies wrote meanwhile, so the catch-up under the
   * lock reads only the batches written since. Validating a busy copy's
   * backlog inside the lock made every copy's hold, and so every wait, long.
   * Never rejects.
   */
  readonly beforeLock?: () => Promise<void>;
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

/** An exclusive section that waits for its turn ({@link JournalWriter.exclusive}). */
interface WaitingSection {
  /** Its turn: runs it as the work in flight. */
  start(): void;
  /** It gets no turn any more (the copy failed or closes). */
  giveUp(): void;
}

/** Why the queue was given up when {@link JournalWriter.drain}'s bound passed. */
const DRAIN_BOUND_ERROR = 'MCPack: the journal closed before these records were written: the write lock stayed busy.';

/**
 * The writer of one copy (module comment).
 *
 * @since v2.0 (Phase 19)
 */
export class JournalWriter {
  readonly #o: JournalWriterOptions;
  readonly #idleMs: number;
  readonly #timer: () => number;
  readonly #cursor: JournalCursor;
  readonly #lock: WriteLock;
  readonly #abort = new AbortController();
  #queue: WriterEntry[] = [];
  /** The work in flight: a flush or an exclusive section. While a section waits, there is some: its end gives the next turn. */
  #flushing: Promise<void> | null = null;
  #sections: WaitingSection[] = [];
  /** The last turn was a section's: what is queued goes before the next one. */
  #sectionLast = false;
  /** {@link drain} has begun: no section starts any more. */
  #closing = false;
  #idle: ReturnType<typeof setTimeout> | undefined;
  #failure: { readonly error: unknown } | null = null;
  #stopped = false;
  #halted = false;
  #writing = false;
  #releasedAt: number | undefined;
  /** A flush holds the write lock it took (not startup's, which the store took): released right after `fsync`. */
  #flushHolds = false;
  #acquiredAt = 0;
  #lockWait = 0;

  constructor(options: JournalWriterOptions) {
    this.#o = options;
    this.#cursor = options.cursor ?? { fd: options.fd!, identity: { dev: -1, ino: -1 }, offset: options.offset!, chain: options.chain! };
    this.#lock = options.lock ?? inProcessWriteLock(options.locks!);
    this.#idleMs = options.idleFlushMs ?? IDLE_FLUSH_MS;
    this.#timer = options.timer ?? (() => performance.now());
  }

  /** The chain after the last batch written or caught up on. */
  get chain(): JournalChain {
    return this.#cursor.chain;
  }

  /** The journal's length as this copy knows it: where the next batch goes. */
  get offset(): number {
    return this.#cursor.offset;
  }

  /** The error that put the copy in the failed state, or null. */
  get failure(): { readonly error: unknown } | null {
    return this.#failure;
  }

  /**
   * Whether a flush is past its catch-up and holds the write lock: no other
   * copy can append now, and this copy's own batch may be in flight, so a
   * fresh read has nothing to read (19-08).
   */
  get writing(): boolean {
    return this.#writing;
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
   * A cross-copy conflict (D-19-09; 19-08): each queued batch in `stale`
   * failed its `expect` on the key named, against another copy's batch. It
   * fails, and so does every later queued batch of this copy that touches a
   * key a failed batch touched, each as `version:<key>` marked `crossCopy`:
   * their callers read again and retry (stages 6–9 for a reservation).
   */
  crossCopy(stale: ReadonlyMap<WriterEntry, string>): void {
    const gone = new Set<string>();
    const kept: WriterEntry[] = [];
    for (const entry of this.#queue) {
      const shared = stale.get(entry) ?? (gone.size === 0 ? undefined : sharedKey(entry.keys, gone));
      if (shared === undefined) {
        kept.push(entry);
        continue;
      }
      for (const key of entry.keys) gone.add(key);
      entry.fail({ kind: 'conflict', conflict: `version:${shared}`, crossCopy: true });
    }
    this.#queue = kept;
  }

  /**
   * The failed state from outside a flush (19-08: catch-up refused the
   * journal in a fresh read). Every queued batch fails now, and the copy
   * takes the write lock and keeps it, as a copy whose write failed does, so
   * the deployment fails closed until a restart.
   */
  failFrom(error: unknown): void {
    if (this.#failure !== null) return;
    this.#enterFailed(error, []);
    // A flush waiting for the lock keeps it once it has it; otherwise take it here.
    if (this.#flushing === null && !this.#halted) void this.#lock.acquire({ signal: this.#abort.signal }).catch(() => undefined);
  }

  /**
   * Write `entries` now as one batch, with the write lock already held by the
   * caller (startup, under the lock recovery took). Resolves once they are
   * written and `fsync`ed or failed.
   */
  async writeLocked(entries: readonly WriterEntry[]): Promise<void> {
    await this.#write(entries, []);
  }

  /**
   * Run `body` under the write lock, serialised with this copy's flushes
   * (19-15: compaction, ADR-001 §4.7 item 9). It waits for its turn (module
   * comment), takes the lock with the wait strategy, runs the catch-up
   * (`beforeWrite`, whose repaired tail's `gap` is written first), then
   * `body`, and releases the lock, unless the copy entered the failed state.
   * Batches queued meanwhile wait and are flushed after. Resolves `undefined`
   * without running `body` when the lock can't be had, the copy is in the
   * failed state, or {@link drain} began before its turn. Rejects with what
   * `body` threw. `afterRelease` (19-15 option B) runs
   * synchronously right after the lock is released, when `body` completed.
   */
  async exclusive<T>(body: () => Promise<T>, afterRelease?: (result: T) => void): Promise<T | undefined> {
    if (this.#closing) return undefined;
    let result: T | undefined;
    let completed = false;
    const run = async (): Promise<void> => {
      const waitStart = this.#timer();
      let acquired: boolean;
      try {
        acquired = await this.#lock.acquire({ signal: this.#abort.signal });
      } catch (error: unknown) {
        this.#enterFailed(error, []);
        return;
      }
      if (!acquired || this.#failure !== null) return;
      const acquiredAt = this.#timer();
      let held = true;
      try {
        let prepend: readonly PreparedRecord[];
        try {
          prepend = (await this.#o.beforeWrite?.()) ?? [];
        } catch (error: unknown) {
          this.#enterFailed(error, []);
          return;
        }
        if (prepend.length > 0) {
          this.#writing = true;
          // #write releases only a flush's lock (#flushHolds is false here), so the lock stays held for body.
          await this.#write([], prepend);
          this.#writing = false;
          if (this.#failure !== null) return;
        }
        this.#writing = true;
        result = await body();
        completed = true;
      } finally {
        this.#writing = false;
        if (this.#failure === null && held) {
          held = false;
          this.#lock.release();
          this.#releasedAt = this.#timer();
          // Measured and stamped apart from flushes (MC-5's diagnosis: compaction's hold, unseen until now).
          this.#o.observer?.exclusive?.(acquiredAt - waitStart, this.#releasedAt - acquiredAt);
          this.#o.observer?.stamped?.(waitStart, acquiredAt, this.#releasedAt, 'exclusive');
          // 19-15 option B: the body's own bookkeeping, outside the lock and before anything else of this copy
          // runs (synchronously, in this turn): other copies may write meanwhile, this one can't read yet.
          if (completed) afterRelease?.(result as T);
        }
      }
    };
    await new Promise<void>((resolve, reject) => {
      const start = (): void => {
        const turn = run().finally(() => this.#turnEnded());
        // What `body` throws is its caller's, not of those who wait for this turn to end (`drain`).
        this.#flushing = turn.catch(() => undefined);
        turn.then(resolve, reject);
      };
      this.#sections.push({ start, giveUp: resolve });
      this.#schedule();
    });
    return result;
  }

  /**
   * Flush everything queued now, `durable: false` batches included, without
   * stopping (20-11a: a shutdown's final drain reads only what is on disk).
   * Resolves once the flushes are done, at once when the writer stopped or
   * failed. Batches queued meanwhile are flushed too.
   */
  async flushQueued(): Promise<void> {
    clearTimeout(this.#idle);
    this.#idle = undefined;
    while (!this.#halted && (this.#flushing !== null || (this.#queue.length > 0 && this.#failure === null))) {
      await (this.#flushing ?? this.#flush(true)).catch(() => undefined);
    }
  }

  /**
   * Flush everything queued, `durable: false` batches included, and stop:
   * later batches fail. A section that runs is waited for; one that still
   * waits for its turn is given up. Resolves once the last flush is done. With
   * `timeoutMs`, a write lock that stays busy (another process holds it, or
   * is stopped) is waited for no longer: what is still queued then fails,
   * never written (19-07 carry: close never waits forever).
   */
  async drain(options: { readonly timeoutMs?: number } = {}): Promise<void> {
    this.#closing = true;
    this.#giveUpSections();
    clearTimeout(this.#idle);
    this.#idle = undefined;
    const bound = options.timeoutMs === undefined ? undefined : setTimeout(() => this.#halt(), options.timeoutMs);
    try {
      while (!this.#halted && (this.#flushing !== null || (this.#queue.length > 0 && this.#failure === null))) {
        await (this.#flushing ?? this.#flush(true));
      }
      await this.#flushing;
    } finally {
      clearTimeout(bound);
    }
    this.#stopped = true;
    this.#halt();
    const left = this.#queue;
    this.#queue = [];
    for (const entry of left) entry.fail({ kind: 'failed', error: new Error(DRAIN_BOUND_ERROR) });
  }

  /** Stop waiting for the lock: the acquisition in flight, if any, resolves `false`. */
  #halt(): void {
    this.#halted = true;
    this.#abort.abort();
  }

  #giveUpSections(): void {
    for (const section of this.#sections.splice(0)) section.giveUp();
  }

  /** The work in flight is done: whoever is next starts now, before anything else of this copy runs. */
  #turnEnded(): void {
    this.#flushing = null;
    if (!this.#stopped) this.#schedule();
  }

  /** Gives the next turn, when no work is in flight (module comment, "Turns"). */
  #schedule(): void {
    if (this.#flushing !== null) return;
    if (this.#failure !== null || this.#halted) {
      this.#giveUpSections();
      return;
    }
    const waiting = this.#sections.length > 0;
    if (waiting && !(this.#sectionLast && this.#queue.length > 0)) {
      this.#sectionLast = true;
      this.#sections.shift()!.start();
      return;
    }
    if (this.#queue.length === 0) return;
    if (waiting || this.#queue.some((entry) => entry.durable)) {
      clearTimeout(this.#idle);
      this.#idle = undefined;
      void this.#flush(false);
      return;
    }
    if (this.#idle === undefined) {
      this.#idle = setTimeout(() => {
        this.#idle = undefined;
        if (this.#flushing === null && this.#queue.length > 0 && this.#failure === null && !this.#halted) void this.#flush(true);
      }, this.#idleMs);
      this.#idle.unref();
    }
  }

  /** Flush while durable batches wait (`all`: any batch), at least once, and only once while a section waits; one flush in flight. */
  #flush(all: boolean): Promise<void> {
    this.#sectionLast = false;
    const run = async (): Promise<void> => {
      let first = true;
      while (
        this.#failure === null &&
        !this.#halted &&
        this.#queue.length > 0 &&
        (first || (this.#sections.length === 0 && (all || this.#queue.some((entry) => entry.durable))))
      ) {
        first = false;
        await this.#o.beforeLock?.();
        const waitStart = this.#timer();
        // Fairness (19-08): right after releasing, a copy that another copy may be waiting for lets it go first.
        const window = this.#lock.handoffWindowMs;
        const waiterLikely = this.#lock.contended || this.#o.othersActive?.() === true;
        if (waiterLikely && this.#releasedAt !== undefined && waitStart - this.#releasedAt < window) {
          await yieldHandoff(window, this.#timer);
        }
        let acquired: boolean;
        try {
          acquired = await this.#lock.acquire({ signal: this.#abort.signal });
        } catch (error: unknown) {
          // The lock can't be used (its worker failed): nothing can be written, so the failed state.
          this.#enterFailed(error, []);
          return;
        }
        if (!acquired) return;
        // Failed while waiting (a fresh read refused the journal): keep the lock (ADR-001 §4.4).
        if (this.#failure !== null) return;
        this.#acquiredAt = this.#timer();
        this.#lockWait = this.#acquiredAt - waitStart;
        this.#flushHolds = true;
        try {
          let prepend: readonly PreparedRecord[];
          try {
            prepend = (await this.#o.beforeWrite?.()) ?? [];
          } catch (error: unknown) {
            this.#enterFailed(error, []);
            return;
          }
          this.#writing = true;
          // Taken under the lock and after catch-up, so batches queued while it waited ride this flush.
          await this.#write(this.#take(), prepend);
        } finally {
          this.#writing = false;
          // Written batches released the lock already (#releaseFlushLock); the failed state keeps it (ADR-001 §4.4, QA M3).
          if (this.#failure === null) this.#releaseFlushLock();
          this.#flushHolds = false;
        }
      }
    };
    const flushing = run().finally(() => this.#turnEnded());
    this.#flushing = flushing;
    return flushing;
  }

  /**
   * Releases the lock a flush took, once: right after `fsync`, before the
   * batch's callers resume (19-01's order: release, then resolve), so the work
   * their continuations do never lengthens the hold another copy waits out.
   */
  #releaseFlushLock(): void {
    if (!this.#flushHolds) return;
    this.#flushHolds = false;
    this.#writing = false;
    this.#lock.release();
    this.#releasedAt = this.#timer();
    this.#o.observer?.flushed(this.#lockWait, this.#releasedAt - this.#acquiredAt);
    this.#o.observer?.stamped?.(this.#acquiredAt - this.#lockWait, this.#acquiredAt, this.#releasedAt, 'flush');
  }

  /** The next flush's batches: decisions first, as many as fit one journal batch; at least one when any is queued. */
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

  /** Under the write lock: stamp, refuse what expired, seal, append, `fsync`. `prepend` goes first (a repaired tail's gap). */
  async #write(take: readonly WriterEntry[], prepend: readonly PreparedRecord[]): Promise<void> {
    const time = this.#o.clock.now();
    const live: WriterEntry[] = [];
    const gone = new Set<string>();
    // 21A-04: after the catch-up under the lock, no fenced batch of a superseded copy is written.
    const fence = this.#o.superseded?.() === true;
    for (const entry of take) {
      if (fence && entry.fenced === true) {
        for (const key of entry.keys) gone.add(key);
        entry.fail({ kind: 'conflict', conflict: 'superseded' });
        continue;
      }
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
    if (live.length === 0 && prepend.length === 0) return;

    let built = this.#build(prepend, live, time);
    if (built === undefined) {
      if (prepend.length > 0 && this.#build(prepend, [], time) === undefined) {
        // The journal's own records refused: a bug, and nothing can be written after them.
        this.#enterFailed(new Error("MCPack: internal: the journal refused its own records (a repaired tail's gap)."), live);
        return;
      }
      // A record the journal would refuse got past the store's checks. Find the batches it refuses, one at a
      // time; they fail (nothing of theirs is written), and so do the batches that read them.
      const kept: WriterEntry[] = [];
      const refused = new Set<string>();
      for (const entry of live) {
        const shared = refused.size === 0 ? undefined : sharedKey(entry.keys, refused);
        if (shared === undefined && this.#build(prepend, [...kept, entry], time) !== undefined) {
          kept.push(entry);
          continue;
        }
        for (const key of entry.keys) refused.add(key);
        entry.fail({ kind: 'conflict', conflict: shared === undefined ? 'record_invalid' : `version:${shared}` });
      }
      this.cascade(refused);
      live.splice(0, live.length, ...kept);
      if (live.length === 0 && prepend.length === 0) return;
      built = this.#build(prepend, live, time)!;
    }
    const { records, next, bytes } = built;

    const cursor = this.#cursor;
    try {
      await this.#o.fileOps.appendAt(cursor.fd, bytes, cursor.offset);
      await this.#o.fileOps.fsync(cursor.fd);
    } catch (error: unknown) {
      this.#enterFailed(error, live);
      return;
    }
    const batchOffset = cursor.offset;
    cursor.chain = next;
    cursor.offset += bytes.length;
    this.#o.onFlushed?.();
    this.#releaseFlushLock();
    if (prepend.length > 0) this.#o.onPrepended?.(records.slice(0, prepend.length), { batchOffset, firstIndex: 0, time });
    let index = prepend.length;
    for (const entry of live) {
      const n = entry.records.length;
      entry.done(records.slice(index, index + n), { batchOffset, firstIndex: index, time });
      index += n;
    }
  }

  /** The batch `prepend` and `entries` make at `time`: sealed and encoded, or undefined when the journal would refuse it. */
  #build(
    prepend: readonly PreparedRecord[],
    entries: readonly WriterEntry[],
    time: number,
  ): { readonly records: readonly JournalRecord[]; readonly next: JournalChain; readonly bytes: Uint8Array } | undefined {
    const chain = this.#cursor.chain;
    try {
      const sealed = chain.seal([...prepend, ...entries.flatMap((entry) => entry.records)], { time, writer: this.#o.writer });
      const frames = sealed.records.map((record) => encodeRecord(record));
      const bytes = encodeBatch({ writer: this.#o.writer, firstSeq: chain.headSeq + 1, time, frames });
      return { records: sealed.records, next: sealed.next, bytes };
    } catch {
      return undefined;
    }
  }

  /** The failed state: this flush's batches, every queued one and every later one fail; the lock is kept. */
  #enterFailed(error: unknown, live: readonly WriterEntry[]): void {
    const first = this.#failure === null;
    this.#failure = { error };
    if (first) this.#o.onFailed?.();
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
