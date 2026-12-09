/**
 * T-M9 (plan 19-01): the one journal writer every lock-handoff variant
 * shares, so only the wait for the write lock differs between variants
 * (19-TM9-lock-handoff.md §2).
 *
 * It is the seed of 19-07's writer: 19-07 copies it rather than importing
 * it. The design is ADR-001 §4.4 and D-19-10:
 * - One ordered queue per copy, and at most one flush in flight.
 * - A flush starts as soon as a durable entry is queued and no flush is in
 *   flight, including the instant the previous flush's `fsync` returns.
 *   Deferred entries (`durable: false`) start no flush of their own: they
 *   ride the next flush, or a 20 ms idle timer flushes them.
 * - A flush:
 *   1. is ready;
 *   2. acquires the write lock;
 *   3. catches up on batches other copies appended (headers, checksums,
 *      sequence continuity, chain head);
 *   4. takes the whole queue as one batch and checks its compare-and-set
 *      entries against the head;
 *   5. assigns sequence numbers and chain hashes;
 *   6. writes every byte with positional `writeSync` calls;
 *   7. awaits `fs.fsync`;
 *   8. releases the lock;
 *   9. settles the entries.
 *   While the lock is held, nothing is awaited but `fsync` (TM9-4).
 * - Format: 19-FORMAT-DRAFT §2.1 (44-byte header, CRC-32 through
 *   `zlib.crc32`, little-endian) and §2.4 (two-level hash: the body digest at
 *   enqueue, outside the lock; only the short chain hash under it).
 *
 * Left out on purpose (19-07 builds them; 19-16 re-measures): full chain
 * re-verification during catch-up, torn-tail repair, and the failed state's
 * lock retention. Here a write or fsync error rejects everything and the run
 * aborts.
 *
 * Also here, because every copy and variant II's gate use them: W1's records
 * (16-THRESHOLDS §4.4), the per-person turn and the call site, and the
 * journal checker the orchestrator runs after every run.
 *
 * @since v2.0 (Phase 19, plan 19-01)
 */

import { createHash } from 'node:crypto';
import { closeSync, fstatSync, fsync, openSync, readSync, writeSync } from 'node:fs';
import { crc32 } from 'node:zlib';

// ─── Format ─────────────────────────────────────────────────────────────────

export const HEADER_BYTES = 44;
export const MAGIC = 'MCJ1';
export const FORMAT = 1;
/** 19-FORMAT-DRAFT §2.1: at most 4 MiB of payload per batch. */
export const MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;
/** The chain's first `prev`: the method, a colon, and 96 zeros (19-FORMAT-DRAFT §2.4). */
export const GENESIS = `sha384:${'0'.repeat(96)}`;
/** D-19-10: deferred records wait at most this long for a durable batch to ride. */
export const IDLE_FLUSH_MS = 20;

const sha384 = (text: string): string => `sha384:${createHash('sha384').update(text).digest('hex')}`;

/** The chain hash of one record (19-FORMAT-DRAFT §2.4; no evidence chain in the harness). */
export function chainHash(kind: string, seq: number, prev: string, bodyDigest: string): string {
  return sha384(JSON.stringify(['mcpack-journal', 1, kind, seq, prev, null, null, bodyDigest]));
}

export type RecordKind = 'state' | 'evidence';

/** A record body, before the chain fields. */
export interface RecordBody {
  readonly kind: RecordKind;
  readonly [field: string]: unknown;
}

interface Prepared {
  readonly kind: RecordKind;
  readonly json: string;
  readonly digest: string;
}

/** Serializes a body and computes its digest: done at enqueue, outside the lock. */
function prepare(body: RecordBody): Prepared {
  const json = JSON.stringify(body);
  return { kind: body.kind, json, digest: sha384(json) };
}

/** One frame's JSON: the envelope with the chain fields and the body. */
function frameJson(r: Prepared, seq: number, prev: string, hash: string): string {
  return `{"v":0,"kind":"${r.kind}","seq":${seq},"prev":"${prev}","hash":"${hash}","body":${r.json}}`;
}

interface Header {
  readonly writer: number;
  readonly firstSeq: number;
  readonly count: number;
  readonly payloadBytes: number;
  readonly time: number;
  readonly payloadCrc: number;
}

function encodeHeader(h: Header): Buffer {
  const b = Buffer.alloc(HEADER_BYTES);
  b.write(MAGIC, 0, 'latin1');
  b.writeUInt16LE(FORMAT, 4);
  b.writeUInt16LE(0, 6);
  b.writeUInt32LE(h.writer, 8);
  b.writeBigUInt64LE(BigInt(h.firstSeq), 12);
  b.writeUInt32LE(h.count, 20);
  b.writeUInt32LE(h.payloadBytes, 24);
  b.writeBigUInt64LE(BigInt(h.time), 28);
  b.writeUInt32LE(h.payloadCrc, 36);
  b.writeUInt32LE(crc32(b.subarray(0, 40)), 40);
  return b;
}

/** Parses and checks one header (magic, format, flags, header checksum, limits); throws on damage. */
export function decodeHeader(b: Buffer, at: number): Header {
  if (b.length - at < HEADER_BYTES) throw new Error(`journal: a header is cut short at byte ${at}`);
  if (b.toString('latin1', at, at + 4) !== MAGIC) throw new Error(`journal: bad magic at byte ${at}`);
  if (b.readUInt16LE(at + 4) !== FORMAT || b.readUInt16LE(at + 6) !== 0) throw new Error(`journal: unknown format or flags at byte ${at}`);
  if (crc32(b.subarray(at, at + 40)) !== b.readUInt32LE(at + 40)) throw new Error(`journal: header checksum mismatch at byte ${at}`);
  const h: Header = {
    writer: b.readUInt32LE(at + 8),
    firstSeq: Number(b.readBigUInt64LE(at + 12)),
    count: b.readUInt32LE(at + 20),
    payloadBytes: b.readUInt32LE(at + 24),
    time: Number(b.readBigUInt64LE(at + 28)),
    payloadCrc: b.readUInt32LE(at + 36),
  };
  if (h.count < 1 || h.payloadBytes > MAX_PAYLOAD_BYTES) throw new Error(`journal: bad count or payload length at byte ${at}`);
  return h;
}

/** Walks a payload's frames; calls `each` with every frame's JSON text and returns the count. */
function walkFrames(payload: Buffer, each: (json: string, index: number) => void): number {
  let p = 0;
  let i = 0;
  while (p < payload.length) {
    if (payload.length - p < 4) throw new Error('journal: a frame length is cut short');
    const len = payload.readUInt32LE(p);
    if (len > payload.length - p - 4) throw new Error('journal: a frame runs past its payload');
    each(payload.toString('utf8', p + 4, p + 4 + len), i);
    p += 4 + len;
    i++;
  }
  return i;
}

// ─── I/O and lock seams ─────────────────────────────────────────────────────

/** What the writer needs from the file system; every call is synchronous but `fsync`. */
export interface WriterIo {
  size(fd: number): number;
  read(fd: number, buf: Buffer, position: number): number;
  write(fd: number, buf: Buffer, offset: number, length: number, position: number): number;
  fsync(fd: number): Promise<void>;
}

export const realIo: WriterIo = {
  size: (fd) => fstatSync(fd).size,
  read: (fd, buf, position) => readSync(fd, buf, 0, buf.length, position),
  write: (fd, buf, offset, length, position) => writeSync(fd, buf, offset, length, position),
  fsync: (fd) => new Promise<void>((resolve, reject) => fsync(fd, (err) => (err ? reject(err) : resolve()))),
};

/** The write lock as the writer sees it. Every variant implements it (strategies.ts). */
export interface BatchLock {
  /** Resolves with the number of attempts once this copy holds the write lock. */
  acquire(): Promise<number>;
  /** Releases the write lock. Synchronous: the writer awaits nothing after `fsync`. */
  release(): void;
}

/** One flush, timed on the process's monotonic clock (ns). */
export interface FlushStat {
  /** The flush became ready: a durable entry queued with no flush in flight, or the idle timer fired. */
  readonly ready: bigint;
  /** The writer resumed holding the lock. Lock wait = acquired − ready. */
  readonly acquired: bigint;
  /** Just before the writer released the lock. */
  readonly releasing: bigint;
  /** Just after it released the lock. */
  readonly released: bigint;
  readonly attempts: number;
  readonly records: number;
  readonly bytes: number;
  readonly caughtUpBytes: number;
  /** Entries refused by a compare-and-set conflict in this flush. */
  readonly refused: number;
}

/** A compare-and-set on one counter key (WD): the entry is refused unless the head holds `expect`. */
export interface Cas {
  readonly key: string;
  readonly expect: number;
  readonly set: number;
}

/** Thrown to a caller whose entry lost a compare-and-set; it reruns from its turn. */
export class ConflictError extends Error {
  constructor(key: string) {
    super(`conflict on ${key}`);
    this.name = 'ConflictError';
  }
}

interface Pending {
  readonly records: readonly Prepared[];
  readonly durable: boolean;
  readonly cas: Cas | null;
  readonly resolve: () => void;
  readonly reject: (err: Error) => void;
}

export interface WriterOptions {
  readonly fd: number;
  readonly lock: BatchLock;
  /** The copy's writer number, stamped on every batch header. */
  readonly writerNumber: number;
  readonly io?: WriterIo;
  /** The monotonic clock; injected by TM9-3. */
  readonly now?: () => bigint;
  readonly idleFlushMs?: number;
  /** Apply other copies' counter writes during catch-up (WD). */
  readonly trackKeys?: boolean;
  readonly onFlush?: (stat: FlushStat) => void;
  /** Called once if a flush throws (a write, fsync or catch-up error); every entry is rejected too. */
  readonly onError?: (err: Error) => void;
}

// ─── The writer ─────────────────────────────────────────────────────────────

export class JournalWriter {
  private readonly fd: number;
  private readonly lock: BatchLock;
  private readonly io: WriterIo;
  private readonly now: () => bigint;
  private readonly idleFlushMs: number;
  private readonly queue: Pending[] = [];
  private durableQueued = 0;
  private flushing = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private failed: Error | null = null;
  /** Bytes of the journal this copy has read or written. */
  private end = 0;
  private headSeq = 0;
  private headHash = GENESIS;
  /** Counter values as of the last catch-up, plus this copy's written entries. */
  private readonly headView = new Map<string, number>();
  /** The latest queued counter value per key, and how many queued entries set it. */
  private readonly pendingView = new Map<string, { value: number; count: number }>();
  private idleWaiters: (() => void)[] = [];

  constructor(private readonly opts: WriterOptions) {
    this.fd = opts.fd;
    this.lock = opts.lock;
    this.io = opts.io ?? realIo;
    this.now = opts.now ?? (() => process.hrtime.bigint());
    this.idleFlushMs = opts.idleFlushMs ?? IDLE_FLUSH_MS;
  }

  /**
   * Queues records as one entry. A durable entry resolves once its batch is
   * on disk; a deferred one resolves with its batch too, but nobody waits.
   * With `cas`, the entry is refused with a ConflictError unless the head
   * holds `cas.expect` when its batch is written.
   */
  append(bodies: readonly RecordBody[], opts: { durable: boolean; cas?: Cas }): Promise<void> {
    if (this.failed) return Promise.reject(this.failed);
    const records = bodies.map(prepare);
    return new Promise<void>((resolve, reject) => {
      const cas = opts.cas ?? null;
      this.queue.push({ records, durable: opts.durable, cas, resolve, reject });
      if (opts.durable) this.durableQueued++;
      if (cas) {
        const p = this.pendingView.get(cas.key);
        this.pendingView.set(cas.key, { value: cas.set, count: (p?.count ?? 0) + 1 });
      }
      if (this.flushing) return;
      if (opts.durable) this.start();
      else this.armIdle();
    });
  }

  /** The copy's view of a counter: its latest queued value, else the head as of the last catch-up. */
  view(key: string): number {
    return this.pendingView.get(key)?.value ?? this.headView.get(key) ?? 0;
  }

  /** The highest sequence number this copy has read or written. */
  get head(): { readonly seq: number; readonly hash: string; readonly end: number } {
    return { seq: this.headSeq, hash: this.headHash, end: this.end };
  }

  /** Resolves once nothing is queued or in flight (deferred entries are flushed first). */
  drain(): Promise<void> {
    if (!this.flushing && this.queue.length === 0) return Promise.resolve();
    if (!this.flushing) this.start();
    return new Promise<void>((resolve) => this.idleWaiters.push(resolve));
  }

  private armIdle(): void {
    if (this.idleTimer || this.flushing) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.flushing && this.queue.length > 0) this.start();
    }, this.idleFlushMs);
  }

  private start(): void {
    if (this.flushing || this.failed) return;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.flushing = true;
    const ready = this.now();
    this.flush(ready).catch((err: unknown) => this.fail(err instanceof Error ? err : new Error(String(err))));
  }

  private async flush(ready: bigint): Promise<void> {
    const attempts = await this.lock.acquire();
    // ── The lock is held from here to release(): only fsync is awaited. ──
    const acquired = this.now();
    const batch = this.queue.splice(0);
    for (const p of batch) if (p.durable) this.durableQueued--;
    const caughtUpBytes = this.catchUp();
    const failedKeys = new Set<string>();
    const kept: Pending[] = [];
    const refused: Pending[] = [];
    for (const p of batch) {
      if (p.cas) {
        const current = this.headView.get(p.cas.key) ?? 0;
        if (failedKeys.has(p.cas.key) || current !== p.cas.expect) {
          failedKeys.add(p.cas.key);
          refused.push(p);
          continue;
        }
        this.headView.set(p.cas.key, p.cas.set);
      }
      kept.push(p);
    }
    let bytes = 0;
    let records = 0;
    if (kept.length > 0) {
      const encoded = this.encode(kept);
      this.writeAll(encoded.buf);
      bytes = encoded.buf.length;
      records = encoded.records;
      await this.io.fsync(this.fd);
    }
    const releasing = this.now();
    this.lock.release();
    const released = this.now();
    // ── Released. ──
    for (const p of batch) if (p.cas) this.unpend(p.cas.key);
    for (const p of kept) p.resolve();
    for (const p of refused) p.reject(new ConflictError(p.cas!.key));
    if (failedKeys.size > 0) this.refuseQueued(failedKeys);
    this.flushing = false;
    this.opts.onFlush?.({ ready, acquired, releasing, released, attempts, records, bytes, caughtUpBytes, refused: refused.length });
    this.next();
  }

  /** Entries queued after a refused one on the same key were built on it, so they are refused too (D-19-09). */
  private refuseQueued(keys: ReadonlySet<string>): void {
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const p = this.queue[i]!;
      if (p.cas && keys.has(p.cas.key)) {
        this.queue.splice(i, 1);
        if (p.durable) this.durableQueued--;
        this.unpend(p.cas.key);
        p.reject(new ConflictError(p.cas.key));
      }
    }
    for (const key of keys) if (!this.queue.some((p) => p.cas?.key === key)) this.pendingView.delete(key);
  }

  private unpend(key: string): void {
    const p = this.pendingView.get(key);
    if (!p) return;
    if (p.count <= 1) this.pendingView.delete(key);
    else this.pendingView.set(key, { value: p.value, count: p.count - 1 });
  }

  private next(): void {
    if (this.failed) return;
    if (this.durableQueued > 0) this.start();
    else if (this.queue.length > 0) this.armIdle();
    else {
      const waiters = this.idleWaiters;
      this.idleWaiters = [];
      for (const w of waiters) w();
    }
  }

  /** Reads and checks the batches other copies appended since this copy's last read or write. */
  private catchUp(): number {
    const size = this.io.size(this.fd);
    if (size === this.end) return 0;
    if (size < this.end) throw new Error(`journal: the file shrank from ${this.end} to ${size} bytes`);
    const buf = Buffer.allocUnsafe(size - this.end);
    let got = 0;
    while (got < buf.length) {
      const n = this.io.read(this.fd, buf.subarray(got), this.end + got);
      if (n <= 0) throw new Error('journal: a catch-up read returned no bytes');
      got += n;
    }
    let at = 0;
    while (at < buf.length) {
      const h = decodeHeader(buf, at);
      if (h.firstSeq !== this.headSeq + 1) throw new Error(`journal: sequence gap (expected ${this.headSeq + 1}, found ${h.firstSeq})`);
      const payload = buf.subarray(at + HEADER_BYTES, at + HEADER_BYTES + h.payloadBytes);
      if (payload.length !== h.payloadBytes) throw new Error('journal: a payload is cut short');
      if (crc32(payload) !== h.payloadCrc) throw new Error(`journal: payload checksum mismatch in the batch at ${this.end + at}`);
      let lastJson = '';
      const count = walkFrames(payload, (json) => {
        lastJson = json;
        if (this.opts.trackKeys) this.applyFrame(json);
      });
      if (count !== h.count) throw new Error('journal: the frame count does not match the header');
      const last = JSON.parse(lastJson) as { seq?: unknown; hash?: unknown };
      if (last.seq !== h.firstSeq + h.count - 1 || typeof last.hash !== 'string') throw new Error('journal: the last frame does not match its header');
      this.headSeq = last.seq;
      this.headHash = last.hash;
      at += HEADER_BYTES + h.payloadBytes;
    }
    this.end = size;
    return buf.length;
  }

  /** WD: applies another copy's counter write to the head view. */
  private applyFrame(json: string): void {
    const frame = JSON.parse(json) as { body?: { kind?: unknown; key?: unknown; value?: { n?: unknown } } };
    const body = frame.body;
    if (body?.kind === 'state' && typeof body.key === 'string' && typeof body.value?.n === 'number') {
      this.headView.set(body.key, body.value.n);
    }
  }

  private encode(kept: readonly Pending[]): { buf: Buffer; records: number } {
    const frames: Buffer[] = [];
    let seq = this.headSeq;
    let prev = this.headHash;
    for (const p of kept) {
      for (const r of p.records) {
        seq++;
        const hash = chainHash(r.kind, seq, prev, r.digest);
        const body = Buffer.from(frameJson(r, seq, prev, hash), 'utf8');
        const len = Buffer.allocUnsafe(4);
        len.writeUInt32LE(body.length, 0);
        frames.push(len, body);
        prev = hash;
      }
    }
    const payload = Buffer.concat(frames);
    if (payload.length > MAX_PAYLOAD_BYTES) throw new Error(`journal: a batch of ${payload.length} bytes is over the limit`);
    const records = seq - this.headSeq;
    const header = encodeHeader({
      writer: this.opts.writerNumber,
      firstSeq: this.headSeq + 1,
      count: records,
      payloadBytes: payload.length,
      time: Date.now(),
      payloadCrc: crc32(payload),
    });
    this.headSeq = seq;
    this.headHash = prev;
    return { buf: Buffer.concat([header, payload]), records };
  }

  /** One positional write of every byte, retrying a partial write from where it stopped (F-2). */
  private writeAll(buf: Buffer): void {
    let off = 0;
    while (off < buf.length) {
      const n = this.io.write(this.fd, buf, off, buf.length - off, this.end + off);
      if (n <= 0) throw new Error('journal: a write wrote no bytes');
      off += n;
    }
    this.end += buf.length;
  }

  private fail(err: Error): void {
    if (this.failed) return;
    this.failed = err;
    const pending = this.queue.splice(0);
    for (const p of pending) p.reject(err);
    this.opts.onError?.(err);
  }
}

// ─── W1's records, the per-person turn and the call site ────────────────────

/** W1's call arguments (test/harness/corpus.ts `w1Args`). */
export interface W1Args {
  readonly customer_id: string;
  readonly amount: number;
  readonly currency: string;
  readonly note: string;
  readonly idem: string;
}

/** Body sizes of W1's four records (16-THRESHOLDS §4.4; 19-TM9-lock-handoff.md §2). */
export const W1_RECORD_BYTES = { reservation: 200, authorized: 600, commit: 200, completed: 400 } as const;

/** Pads a body to `bytes` of JSON with a `pad` field (never shorter than the body without it). */
function padded(body: Record<string, unknown> & { kind: RecordKind }, bytes: number): RecordBody {
  const base = JSON.stringify({ ...body, pad: '' }).length;
  return { ...body, pad: 'x'.repeat(Math.max(0, bytes - base)) };
}

const KEYED = (tag: string, s: string): string => `hmac-sha384:k1:${tag}${s.padEnd(80, '0').slice(0, 88)}`;

/**
 * W1's records for one call. `counter` (WD) makes the reservation the
 * counter's new value, written under `counter.key`.
 */
export function w1Records(
  args: W1Args,
  counter?: { readonly key: string; readonly value: number },
): { durable: RecordBody[]; deferred: RecordBody[] } {
  const key = counter?.key ?? `budget/${args.customer_id}`;
  const value = counter ? { n: counter.value } : { reserved: args.amount, currency: args.currency };
  const at = Date.now();
  return {
    durable: [
      padded({ kind: 'state', key, value, op: args.idem, at }, W1_RECORD_BYTES.reservation),
      padded(
        {
          kind: 'evidence',
          type: 'authorized',
          tool: 'bench_noop',
          principal: KEYED('p', args.customer_id),
          args: KEYED('a', args.idem),
          role: 'agent',
          op: args.idem,
          at,
        },
        W1_RECORD_BYTES.authorized,
      ),
    ],
    deferred: [
      padded({ kind: 'state', key: `commit/${args.idem}`, value: { done: true }, at }, W1_RECORD_BYTES.commit),
      padded({ kind: 'evidence', type: 'completed', tool: 'bench_noop', op: args.idem, outcome: 'ok', at }, W1_RECORD_BYTES.completed),
    ],
  };
}

/** A FIFO mutex: one person's turn (D-18-46). */
export class Turn {
  private tail: Promise<void> = Promise.resolve();

  /** Resolves with the release function once it is this caller's turn. */
  take(): Promise<() => void> {
    let release!: () => void;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const before = this.tail;
    this.tail = before.then(() => mine);
    return before.then(() => release);
  }
}

/** WD's mode: the turn ends at enqueue (D-19-09) or once the entry is durable (D-18-46). */
export interface WdMode {
  readonly turn: 'enqueue' | 'durable';
}

/** The WD plan counter every call of one person and one plan updates. */
export const WD_KEY = 'plan/P';

/**
 * One gated W1 call against the writer: the durable pair is awaited before
 * the tool "runs", then the deferred pair is queued and not awaited. With
 * WD, the call takes the person's turn, sets the plan counter by
 * compare-and-set, and reruns from the turn on a conflict. Returns the
 * number of reruns.
 */
export class CallSite {
  private readonly turn = new Turn();
  conflicts = 0;

  constructor(
    private readonly writer: JournalWriter,
    private readonly wd: WdMode | null,
    private readonly onDeferredError: (err: Error) => void,
  ) {}

  async call(args: W1Args): Promise<number> {
    if (!this.wd) {
      const recs = w1Records(args);
      await this.writer.append(recs.durable, { durable: true });
      this.queueDeferred(recs.deferred);
      return 0;
    }
    for (let reruns = 0; ; reruns++) {
      const release = await this.turn.take();
      let durable: Promise<void>;
      let deferred: RecordBody[];
      try {
        const expect = this.writer.view(WD_KEY);
        const recs = w1Records(args, { key: WD_KEY, value: expect + 1 });
        deferred = recs.deferred;
        durable = this.writer.append(recs.durable, { durable: true, cas: { key: WD_KEY, expect, set: expect + 1 } });
        if (this.wd.turn === 'durable') await durable.catch(() => undefined);
      } finally {
        release();
      }
      try {
        await durable;
      } catch (err) {
        if (err instanceof ConflictError) {
          this.conflicts++;
          continue;
        }
        throw err;
      }
      this.queueDeferred(deferred);
      return reruns;
    }
  }

  private queueDeferred(records: RecordBody[]): void {
    this.writer.append(records, { durable: false }).catch((err: unknown) => {
      if (!(err instanceof ConflictError)) this.onDeferredError(err instanceof Error ? err : new Error(String(err)));
    });
  }
}

// ─── Journal check (run after every run) ────────────────────────────────────

export interface JournalCheck {
  readonly batches: number;
  readonly records: number;
  readonly lastSeq: number;
  readonly bytes: number;
  /** Batches per writer number. */
  readonly byWriter: Readonly<Record<string, number>>;
  readonly chainChecked: boolean;
}

/**
 * Reads a whole journal: every header and payload checksum, sequence
 * continuity across writers and, with `chain`, every record's chain hash
 * and link. Throws on any damage: after a run, that would mean exclusion
 * broke.
 */
export function checkJournal(path: string, opts: { chain: boolean }): JournalCheck {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const head = Buffer.allocUnsafe(HEADER_BYTES);
    let pos = 0;
    let seq = 0;
    let prev = GENESIS;
    let batches = 0;
    const byWriter: Record<string, number> = {};
    while (pos < size) {
      if (readSync(fd, head, 0, HEADER_BYTES, pos) !== HEADER_BYTES) throw new Error(`journal: a header is cut short at byte ${pos}`);
      const h = decodeHeader(head, 0);
      if (h.firstSeq !== seq + 1) throw new Error(`journal: sequence gap or repeat at byte ${pos} (expected ${seq + 1}, found ${h.firstSeq})`);
      const payload = Buffer.allocUnsafe(h.payloadBytes);
      if (readSync(fd, payload, 0, h.payloadBytes, pos + HEADER_BYTES) !== h.payloadBytes) throw new Error(`journal: a payload is cut short at byte ${pos}`);
      if (crc32(payload) !== h.payloadCrc) throw new Error(`journal: payload checksum mismatch at byte ${pos}`);
      const count = walkFrames(payload, (json, i) => {
        if (!opts.chain) return;
        const f = JSON.parse(json) as { kind: string; seq: number; prev: string; hash: string; body: RecordBody };
        if (f.seq !== h.firstSeq + i) throw new Error(`journal: record seq ${f.seq} out of order`);
        if (f.prev !== prev) throw new Error(`journal: chain broken at seq ${f.seq}`);
        if (f.kind !== f.body.kind || chainHash(f.kind, f.seq, f.prev, sha384(JSON.stringify(f.body))) !== f.hash) {
          throw new Error(`journal: hash mismatch at seq ${f.seq}`);
        }
        prev = f.hash;
      });
      if (count !== h.count) throw new Error(`journal: frame count mismatch at byte ${pos}`);
      seq = h.firstSeq + h.count - 1;
      byWriter[String(h.writer)] = (byWriter[String(h.writer)] ?? 0) + 1;
      batches++;
      pos += HEADER_BYTES + h.payloadBytes;
    }
    return { batches, records: seq, lastSeq: seq, bytes: size, byWriter, chainChecked: opts.chain };
  } finally {
    closeSync(fd);
  }
}
