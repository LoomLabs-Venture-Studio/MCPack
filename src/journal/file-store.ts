/**
 * The file store for one copy (ADR-001 §4.1–§4.5; D-19-09, D-19-10, D-19-11,
 * D-19-15, D-19-16, D-19-17, D-19-18; 19-FORMAT-DRAFT §2.3; plan 19-07).
 *
 * A {@link StateStore} with `durability: 'durable'` and `sharing: 'host'`
 * over the journal file (`<journal.dir>/journal`), written by one
 * {@link JournalWriter}. It passes the same contract as the in-memory store
 * (`test/support/store-contract.ts`).
 *
 * **The copy's view.** State keys are held in memory: the durable view (what
 * reached the disk) plus this copy's queued writes over it. `get` and `scan`
 * see the queued writes, so a person's next call reads what the last one
 * reserved before it is on disk (D-19-09); a queued write's version is a
 * provisional negative number, accepted by `expect` until the write lands
 * and as an alias of its seq after. On disk, a key's version is the `seq` of
 * the record that last wrote it (D-19-17), so it never repeats across a
 * delete, a recreate or a restart.
 *
 * **Evidence and outbox entries** (D-19-15). `evidence/…` and `outbox/…`
 * puts become `evidence` and `event` records, chained with a `seq`. The store
 * keeps only an index (key → where the record is) so `expect: 0` still
 * refuses a second write; `get` reads the record back from disk and returns
 * it as it was committed (the journal's chain fields are in
 * {@link FileStateStore.readAfter}). They become visible only once durable,
 * so hold-event delivery never sends an event that isn't on disk.
 *
 * **Two-phase commit** ({@link FileStateStore.commitQueued}): a batch is
 * validated against the copy's view, its queued batches included, then
 * queued; `queued` settles there, `durable` once it is on disk. `commit`
 * keeps its contract by waiting for `durable` (`durable: false` resolves at
 * `queued`), and calls `onQueued` on the way, which is how the pipeline ends
 * a person's turn at the queue through the store wrappers.
 *
 * **`notAfter`** is checked against the gate clock ({@link createGateClock})
 * when a batch is queued and again when it is appended under the write lock;
 * a batch refused there fails the queued batches that read its writes (the
 * cascade, D-19-09), whose callers retry.
 *
 * **The durable wait** (D-19-11): a durable batch not on disk within
 * `durableWaitTimeoutMs` (lock wait, write and `fsync`) answers
 * `durable_timeout`. It stays queued; if it lands later, `onLate` runs and
 * what it reserved stays charged.
 *
 * **Opening** (ADR-001 §4.5; D-19-18): under the write lock, recovery (19-04)
 * reads the journal, observing every batch header time on the gate clock
 * (which restores the high-water mark); the copy's generation and
 * fingerprint are compared with the journal's highest (ADR-001 §4.7 item
 * 10); the journal is compared with the checkpoint store's latest
 * checkpoint when the sink keeps checkpoints (19-13,
 * {@link FileStoreOptions.startupCheck}); then one batch is appended: the
 * deployment's first `checkpoint` (an empty journal), the `gap` of a
 * repaired torn tail (or of a repair whose
 * `gap` a crash lost: 19-04's double-fault window), and this copy's `writer`
 * record.
 *
 * One copy (19-07). Catch-up on other copies' batches, `fresh` reads and the
 * cross-copy cascade are 19-08's; the writer takes the write lock per flush
 * through {@link LockProvider}, so a second process never writes unserialised.
 *
 * @since v2.0 (Phase 19)
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { PERSISTED_LIMITS } from '../contracts.js';
import type { Digest } from '../crypto/digest.js';
import { SampleWindow, round3 } from '../metrics.js';
import type { MCPackMetrics } from '../metrics.js';
import { createGateClock } from '../state/memory-store.js';
import type { GateClock } from '../state/memory-store.js';
import { buildGateEvidence, EVIDENCE_PREFIX, evidenceKey, OUTBOX_PREFIX, UNCHAINED } from '../state/records.js';
import type {
  CommitBatch,
  CommitOptions,
  CommitResult,
  EvidenceRecord,
  HashSetting,
  RecoveryReport,
  ScanOptions,
  StateStore,
  TwoPhaseCommit,
  Versioned,
} from '../state/store.js';
import { evidenceTagMismatch, prepareRecord, sameSetting, zeroDigest } from './chain.js';
import type { EvidenceBody, PreparedRecord, UnchainedRecord } from './chain.js';
import { createFileDurably } from './dir.js';
import type { FileOps } from './fileops.js';
import { checkRecordShape, decodeHeader, decodePayload, decodeRecord, HEADER_BYTES, MAX_PAYLOAD_BYTES, MAX_RECORDS, MAX_WRITER } from './format.js';
import type { JournalRecord, WriterRecord } from './format.js';
import type { LockProvider } from './locks.js';
import { recover } from './recover.js';
import type { GapInput, RecoveredBatch } from './recover.js';
import { frameBound, JournalWriter } from './writer.js';
import type { EntryFailure, WriterEntry, WrittenAt } from './writer.js';

/** The journal file in the journal directory (§1). @since v2.0 (Phase 19) */
export const JOURNAL_FILE = 'journal';

/** The durable-wait timeout's default (§6.1; D-19-11). @since v2.0 (Phase 19) */
export const DEFAULT_DURABLE_WAIT_TIMEOUT_MS = 2_000;

/** How long startup waits for the write lock before refusing. @since v2.0 (Phase 19) */
export const STARTUP_LOCK_TIMEOUT_MS = 10_000;

/** Records whose size passed this share of the record limit count in `metrics().records.nearCap` (ADR-001 §4.6). */
const NEAR_CAP = 0.8 * PERSISTED_LIMITS.recordBytes;

/**
 * Gate records the journal writes itself (a deployment's first checkpoint, a
 * repaired tail's gap, later switches and compaction): never committed by a
 * caller, so never keyed state; {@link FileStateStore.readAfter} has them.
 */
const JOURNAL_PHASES: ReadonlySet<string> = new Set(['checkpoint', 'gap', 'alarm_gap']);

/** Evidence phases that decide (red team RT-15): an approver decision, a dead-letter action, the sweep's expiry. */
const DECIDING_PHASES: ReadonlySet<string> = new Set(['approval', 'dead_letter', 'expired']);

/**
 * What this copy's `writer` record says about it (§2.3; ADR-001 §4.7 item 10).
 *
 * @since v2.0 (Phase 19)
 */
export interface WriterIdentity {
  /** The manifest's configuration generation; `null` without one (no generation check). */
  readonly generation: number | null;
  readonly fingerprint: string;
  /** The manifest hash, or `null`. */
  readonly manifest: string | null;
  readonly mode: string;
}

/** @since v2.0 (Phase 19) */
export interface FileStoreOptions {
  /** The journal directory, prepared (`prepareJournalDir`). */
  readonly dir: string;
  readonly fileOps: FileOps;
  readonly locks: LockProvider;
  /** The hash setting this copy writes under: the method and the active content and principal key IDs. */
  readonly setting: HashSetting;
  readonly identity: WriterIdentity;
  /** The policy hash the store's own gate records (`checkpoint`, `gap`) name. */
  readonly policyHash: Digest;
  /** The gate clock; default a fresh {@link createGateClock}. */
  readonly clock?: GateClock;
  /** Default {@link DEFAULT_DURABLE_WAIT_TIMEOUT_MS}. */
  readonly durableWaitTimeoutMs?: number;
  readonly idleFlushMs?: number;
  readonly lockRetryMs?: number;
  /** Default {@link STARTUP_LOCK_TIMEOUT_MS}. */
  readonly startupLockTimeoutMs?: number;
  /** Lists a directory (the quarantine, for a lost `gap`); default `fs.promises.readdir`. */
  readonly listDir?: (dir: string) => Promise<readonly string[]>;
  /** Unix ms for quarantine names; default `Date.now`. */
  readonly wallNow?: () => number;
  /** A millisecond clock for the measurements; default `performance.now`. */
  readonly timer?: () => number;
  /**
   * The comparison with the checkpoint store (19-13; ADR-001 §4.5 step 2).
   * `observe` sees every record recovery reads, then this copy's startup
   * batch; `verify` runs after recovery and the generation checks and before
   * this copy writes anything, and refuses startup by throwing, so a refused
   * journal is left as recovery left it.
   */
  readonly startupCheck?: StartupCheck;
}

/**
 * What {@link FileStoreOptions.startupCheck} gets (19-13).
 *
 * @since v2.0 (Phase 19)
 */
export interface StartupCheck {
  observe(record: JournalRecord): void;
  verify(recovered: { readonly status: 'empty' | 'clean' | 'repaired'; readonly headSeq: number; readonly evidenceSeq: number }): void;
}

/** `metrics().journal` without the startup probe, which the assembly adds. @since v2.0 (Phase 19) */
export type JournalMetrics = Omit<NonNullable<MCPackMetrics['journal']>, 'fsyncProbe'>;

/**
 * The file store (module comment).
 *
 * @since v2.0 (Phase 19)
 */
export interface FileStateStore extends StateStore {
  readonly durability: 'durable';
  readonly sharing: 'host';
  /** The gate clock its `notAfter` checks and batch headers use. */
  readonly clock: GateClock;
  commit(batch: CommitBatch, opts?: CommitOptions): Promise<CommitResult>;
  /** Validate and queue; `queued` and `durable` settle as {@link TwoPhaseCommit} says. */
  commitQueued(batch: CommitBatch, opts?: CommitOptions): TwoPhaseCommit;
  scan(prefix: string, opts?: ScanOptions): AsyncIterable<readonly [string, Versioned<unknown>]>;
  /** Durable records after `seq`, in order, at most `limit` (default 1,024), with their chain fields (D-19-16). */
  readAfter(seq: number, opts?: { readonly limit?: number }): Promise<readonly JournalRecord[]>;
  /** This copy's writer number once open, else null. */
  readonly writerNumber: number | null;
  /** The last durable seq. */
  readonly headSeq: number;
  journalMetrics(): JournalMetrics;
  /** Sizes of the records committed (`metrics().records`). */
  recordMetrics(): { readonly sizeP99Bytes: number; readonly nearCap: number };
}

// ─── Messages (§11.1) ───────────────────────────────────────────────────────────

/** §11.1 "Lower generation". @since v2.0 (Phase 19) */
export function lowerGenerationRefusal(mine: number, journal: number): string {
  return (
    `MCPack: this copy's configuration generation is ${mine}, but the journal's is ${journal}. ` +
    "A copy with an older configuration can't start; start it with the current manifest."
  );
}

/** §11.1 "Same generation, other configuration". @since v2.0 (Phase 19) */
export function sameGenerationRefusal(generation: number): string {
  return (
    `MCPack: another configuration already runs as generation ${generation}. ` +
    'Raise deployment.generation in the manifest for a configuration change.'
  );
}

/** The journal's hash setting differs from this copy's keys: a switch, which this version doesn't write yet. @since v2.0 (Phase 19) */
export function settingMismatchRefusal(journal: HashSetting, mine: HashSetting): string {
  return (
    `MCPack: the journal's hash setting is ${journal.alg} with content key "${journal.contentKeyId}" and principal key ` +
    `"${journal.principalKeyId}", but this copy's is ${mine.alg} with "${mine.contentKeyId}" and "${mine.principalKeyId}". ` +
    "Switching the hash method or a key isn't available in this version yet; start with the journal's keys active."
  );
}

/** Startup couldn't take the write lock in time. @since v2.0 (Phase 19) */
export function startupLockRefusal(ms: number): string {
  return (
    `MCPack: the journal's write lock stayed busy for ${ms / 1000} s at startup: another process holds it ` +
    '(a copy in the failed state keeps it until it exits). Stop it, or start again once it is free.'
  );
}

// ─── Helpers ────────────────────────────────────────────────────────────────────

let packageVersion: string | undefined;

/** MCPack's version, for `writer` records: `package.json`'s, read once; `'unknown'` if it can't be read. */
function mcpackVersion(): string {
  if (packageVersion === undefined) {
    try {
      const parsed = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: unknown };
      packageVersion = typeof parsed.version === 'string' ? parsed.version : 'unknown';
    } catch {
      packageVersion = 'unknown';
    }
  }
  return packageVersion;
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) deepFreeze(inner);
  }
  return value;
}

/** The JSON form of a value, or undefined when it has none. */
function toJson(value: unknown): string | undefined {
  try {
    return JSON.stringify(value) as string | undefined;
  } catch {
    return undefined;
  }
}

/** A record's size as the record limit measures it: the UTF-8 of `JSON.stringify([key, value])`. */
function recordBytes(key: string, json: string): number {
  return Buffer.byteLength(JSON.stringify(key), 'utf8') + Buffer.byteLength(json, 'utf8') + 3;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorCode(err: unknown): unknown {
  return (err as { code?: unknown } | null)?.code;
}

function seqOf(record: JournalRecord): number {
  return record.kind === 'evidence' ? record.record.seq : record.seq;
}

const randomId = (): string => randomBytes(16).toString('base64url');

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** An evidence record as committed: the journal's chain fields back to the builders' placeholders. */
function asCommittedEvidence(record: Readonly<Record<string, unknown>>): unknown {
  return { ...record, seq: 0, prev: UNCHAINED, evidenceSeq: 0, evidencePrev: UNCHAINED, hash: UNCHAINED };
}

// ─── Internal state ─────────────────────────────────────────────────────────────

interface ViewEntry {
  readonly version: number;
  /** The provisional version it had while queued, accepted by `expect` too. */
  readonly alias: number | undefined;
  readonly value: unknown;
  read?: Versioned<unknown>;
}

interface PendingWrite {
  readonly batch: QueuedBatch;
  readonly token: number;
  /** null: a delete. */
  readonly value: unknown;
  read?: Versioned<unknown>;
}

/** A queued batch's record, in the order its records are sealed. */
type Slot =
  | { readonly kind: 'state'; readonly key: string; readonly write: PendingWrite }
  | { readonly kind: 'evidence' | 'event'; readonly key: string; readonly value: unknown };

interface QueuedBatch {
  readonly slots: Slot[];
  readonly specials: string[];
  readonly durable: boolean;
  readonly queuedAt: number;
  readonly onLate: (() => void) | undefined;
  /** Settled for the caller: written, failed or timed out. */
  settled: boolean;
  timedOut: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  resolve(result: CommitResult): void;
  reject(error: unknown): void;
}

interface EvidenceLocation {
  readonly seq: number;
  readonly batchOffset: number;
  readonly index: number;
}

interface BatchLocation {
  readonly offset: number;
  readonly firstSeq: number;
  count: number;
}

const OK: CommitResult = Object.freeze({ ok: true });

const conflict = (code: string): CommitResult => Object.freeze({ ok: false, conflict: code });

/**
 * Create the file store over a prepared journal directory. Nothing is read
 * or written until {@link FileStateStore.open}.
 *
 * @since v2.0 (Phase 19)
 */
export function createFileStateStore(options: FileStoreOptions): FileStateStore {
  const { fileOps, locks, setting, identity } = options;
  const clock = options.clock ?? createGateClock();
  const timeoutMs = options.durableWaitTimeoutMs ?? DEFAULT_DURABLE_WAIT_TIMEOUT_MS;
  const timer = options.timer ?? (() => performance.now());
  const path = join(options.dir, JOURNAL_FILE);

  let state: 'new' | 'opening' | 'open' | 'closed' = 'new';
  let writer: JournalWriter | undefined;
  let fd: number | undefined;
  let writerNumber: number | null = null;
  let headSeq = 0;
  let nextToken = 0;

  const view = new Map<string, ViewEntry>();
  const pending = new Map<string, PendingWrite[]>();
  const pendingSpecial = new Map<string, { readonly batch: QueuedBatch; readonly token: number }>();
  const evidence = new Map<string, EvidenceLocation>();
  const outbox = new Map<string, { readonly version: number; readonly value: unknown; read?: Versioned<unknown> }>();
  const batches: BatchLocation[] = [];

  const metrics = {
    flushes: 0,
    flush: new SampleWindow(),
    lockWait: new SampleWindow(),
    durableWait: new SampleWindow(),
    durableTimeouts: 0,
    conflicts: { version: 0, notAfter: 0, crossCopy: 0, recordTooLarge: 0, batchTooLarge: 0 },
    sizes: new SampleWindow(),
    nearCap: 0,
  };

  const countConflict = (code: string): void => {
    if (code.startsWith('version:')) metrics.conflicts.version += 1;
    else if (code === 'notAfter') metrics.conflicts.notAfter += 1;
    else if (code === 'record_too_large') metrics.conflicts.recordTooLarge += 1;
    else if (code === 'batch_too_large') metrics.conflicts.batchTooLarge += 1;
  };

  const notOpen = (): Error =>
    new Error(state === 'closed' ? 'MCPack: the state store is closed.' : "MCPack: internal: the journal store isn't open.");
  const ensureOpen = (): void => {
    if (state !== 'open') throw notOpen();
  };

  // ─── Reading ──────────────────────────────────────────────────────────────

  /** The version `expect` must name for `key` in the copy's view; also accepts an alias. */
  const versionMatches = (key: string, expected: number): boolean => {
    if (key.startsWith(EVIDENCE_PREFIX) || key.startsWith(OUTBOX_PREFIX)) {
      const queued = pendingSpecial.get(key);
      const current = queued?.token ?? evidence.get(key)?.seq ?? outbox.get(key)?.version ?? 0;
      return expected === current;
    }
    const writes = pending.get(key);
    if (writes !== undefined) {
      const top = writes[writes.length - 1]!;
      return expected === (top.value === null ? 0 : top.token);
    }
    const entry = view.get(key);
    if (entry === undefined) return expected === 0;
    return expected === entry.version || (entry.alias !== undefined && expected === entry.alias);
  };

  /** Reads one batch's frames from disk. */
  const readFrames = async (offset: number): Promise<readonly Uint8Array[]> => {
    const head = new Uint8Array(HEADER_BYTES);
    await fileOps.readAt(fd!, head, offset);
    const decoded = decodeHeader(head);
    if (!decoded.ok) throw new Error(`MCPack: internal: no batch header at byte ${offset} of the journal.`);
    const payload = new Uint8Array(decoded.header.payloadBytes);
    await fileOps.readAt(fd!, payload, offset + HEADER_BYTES);
    const frames = decodePayload(decoded.header, payload);
    if (!frames.ok) throw new Error(`MCPack: internal: the batch at byte ${offset} of the journal doesn't decode.`);
    return frames.frames;
  };

  const readRecord = async (offset: number, index: number): Promise<JournalRecord> => {
    const decoded = decodeRecord((await readFrames(offset))[index]!);
    if (!decoded.ok) throw new Error(`MCPack: internal: record ${index} of the batch at byte ${offset} doesn't decode.`);
    return decoded.record;
  };

  /** A durable evidence record, as committed. */
  const readEvidence = async (key: string): Promise<Versioned<unknown> | undefined> => {
    const at = evidence.get(key);
    if (at === undefined) return undefined;
    const record = (await readRecord(at.batchOffset, at.index)) as Extract<JournalRecord, { kind: 'evidence' }>;
    return deepFreeze({ version: at.seq, value: asCommittedEvidence(record.record as unknown as Record<string, unknown>) });
  };

  const readState = (key: string): Versioned<unknown> | undefined => {
    const writes = pending.get(key);
    if (writes !== undefined) {
      const top = writes[writes.length - 1]!;
      if (top.value === null) return undefined;
      return (top.read ??= deepFreeze({ version: top.token, value: top.value }));
    }
    const entry = view.get(key);
    if (entry === undefined) return undefined;
    return (entry.read ??= deepFreeze({ version: entry.version, value: entry.value }));
  };

  const readOutbox = (key: string): Versioned<unknown> | undefined => {
    const entry = outbox.get(key);
    if (entry === undefined) return undefined;
    return (entry.read ??= deepFreeze({ version: entry.version, value: entry.value }));
  };

  const read = async (key: string): Promise<Versioned<unknown> | undefined> => {
    if (key.startsWith(EVIDENCE_PREFIX)) return readEvidence(key);
    if (key.startsWith(OUTBOX_PREFIX)) return readOutbox(key);
    return readState(key);
  };

  // ─── Applying records (recovery and durable batches) ──────────────────────

  const applyRecorded = (record: JournalRecord, batchOffset: number, index: number): void => {
    const seq = seqOf(record);
    if (record.kind === 'state') {
      if (record.value === null) view.delete(record.key);
      else view.set(record.key, { version: seq, alias: undefined, value: record.value });
    } else if (record.kind === 'evidence') {
      if (!JOURNAL_PHASES.has(record.record.phase)) evidence.set(evidenceKey(record.record as unknown as EvidenceRecord), { seq, batchOffset, index });
    } else if (record.kind === 'event') {
      const event = record.event as unknown as Record<string, unknown>;
      outbox.set(`${OUTBOX_PREFIX}${String(event['eventId'])}`, { version: seq, value: { ...event, seq: 0 } });
    }
    headSeq = seq;
  };

  const noteBatch = (offset: number, firstSeq: number, count: number): void => {
    const last = batches[batches.length - 1];
    if (last !== undefined && last.offset === offset) last.count = Math.max(last.count, count);
    else batches.push({ offset, firstSeq, count });
  };

  // ─── Committing ───────────────────────────────────────────────────────────

  const removePending = (batch: QueuedBatch): void => {
    for (const slot of batch.slots) {
      if (slot.kind !== 'state') continue;
      const writes = pending.get(slot.key)!;
      writes.splice(writes.indexOf(slot.write), 1);
      if (writes.length === 0) pending.delete(slot.key);
    }
    for (const key of batch.specials) pendingSpecial.delete(key);
  };

  const done = (batch: QueuedBatch, records: readonly JournalRecord[], at: WrittenAt): void => {
    clearTimeout(batch.timer);
    removePending(batch);
    for (let i = 0; i < records.length; i += 1) {
      const record = records[i]!;
      const slot = batch.slots[i]!;
      const seq = seqOf(record);
      if (slot.kind === 'state') {
        if (slot.write.value === null) view.delete(slot.key);
        else view.set(slot.key, { version: seq, alias: slot.write.token, value: slot.write.value });
      } else if (slot.kind === 'evidence') {
        if (!JOURNAL_PHASES.has(String((slot.value as Record<string, unknown>)['phase']))) {
          evidence.set(slot.key, { seq, batchOffset: at.batchOffset, index: at.firstIndex + i });
        }
      } else {
        outbox.set(slot.key, { version: seq, value: slot.value });
      }
    }
    const last = seqOf(records[records.length - 1]!);
    headSeq = last;
    noteBatch(at.batchOffset, seqOf(records[0]!) - at.firstIndex, at.firstIndex + records.length);
    if (batch.settled) {
      if (batch.timedOut) batch.onLate?.();
      return;
    }
    batch.settled = true;
    if (batch.durable) metrics.durableWait.add(timer() - batch.queuedAt);
    batch.resolve(Object.freeze({ ok: true, seq: last }));
  };

  const fail = (batch: QueuedBatch, failure: EntryFailure): void => {
    clearTimeout(batch.timer);
    removePending(batch);
    if (failure.kind === 'conflict') countConflict(failure.conflict);
    if (batch.settled) return;
    batch.settled = true;
    if (failure.kind === 'conflict') batch.resolve(conflict(failure.conflict));
    else batch.reject(failure.error);
  };

  const settledBoth = (result: CommitResult): TwoPhaseCommit => {
    if (!result.ok) countConflict(result.conflict);
    const settled = Promise.resolve(result);
    return { queued: settled, durable: settled };
  };

  const rejectedBoth = (error: unknown): TwoPhaseCommit => {
    const rejected = Promise.reject(error);
    rejected.catch(() => undefined);
    return { queued: rejected, durable: rejected };
  };

  const commitQueued = (batch: CommitBatch, opts: CommitOptions = {}): TwoPhaseCommit => {
    if (state !== 'open') return rejectedBoth(notOpen());
    const failure = writer!.failure;
    if (failure !== null) return rejectedBoth(failure.error);

    // Each record serialised once: the size check, the stored value and the journal record.
    const states: { kind: 'state'; key: string; value: unknown; bytes: number }[] = [];
    const specials: { kind: 'evidence' | 'event'; key: string; value: Record<string, unknown>; bytes: number }[] = [];
    let total = 0;
    for (const [key, value] of Object.entries(batch.put)) {
      const special = key.startsWith(EVIDENCE_PREFIX) ? 'evidence' : key.startsWith(OUTBOX_PREFIX) ? 'event' : undefined;
      if (value === null) {
        // Records are never deleted (compaction drops them).
        if (special !== undefined) return settledBoth(conflict('record_invalid'));
        states.push({ kind: 'state', key, value: null, bytes: Buffer.byteLength(key, 'utf8') });
        continue;
      }
      const json = toJson(value);
      if (json === undefined) return settledBoth(conflict('record_invalid'));
      const bytes = recordBytes(key, json);
      if (bytes > PERSISTED_LIMITS.recordBytes) return settledBoth(conflict('record_too_large'));
      total += bytes;
      const parsed: unknown = JSON.parse(json);
      if (special === undefined) states.push({ kind: 'state', key, value: parsed, bytes });
      else if (!isObject(parsed)) return settledBoth(conflict('record_invalid'));
      else specials.push({ kind: special, key, value: parsed, bytes });
    }
    if (total > PERSISTED_LIMITS.batchBytes) return settledBoth(conflict('batch_too_large'));
    if (batch.notAfter !== undefined && clock.now() >= batch.notAfter) return settledBoth(conflict('notAfter'));
    for (const [key, expected] of Object.entries(batch.expect ?? {})) {
      if (!versionMatches(key, expected)) return settledBoth(conflict(`version:${key}`));
    }

    // §2.3: state records in key order, then evidence, then events.
    states.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const ordered = [...states, ...specials.filter((s) => s.kind === 'evidence'), ...specials.filter((s) => s.kind === 'event')];
    if (ordered.length === 0) return settledBoth(OK);
    if (ordered.length > MAX_RECORDS) return settledBoth(conflict('batch_too_large'));
    const prepared: PreparedRecord[] = [];
    let payload = 0;
    let decides = false;
    const zero = zeroDigest(setting.alg);
    try {
      for (const item of ordered) {
        let unchained: UnchainedRecord;
        if (item.kind === 'state') {
          unchained = { kind: 'state', key: item.key, value: item.value };
        } else if (item.kind === 'evidence') {
          // Indexed by its own decision ID and phase, so the key survives a restart.
          if (item.key !== evidenceKey(item.value as unknown as EvidenceRecord)) return settledBoth(conflict('record_invalid'));
          const probe = { v: 0, kind: 'evidence', record: { ...item.value, seq: 1, prev: zero, evidenceSeq: 1, evidencePrev: zero, hash: zero } };
          if (!checkRecordShape(probe).ok || evidenceTagMismatch(item.value, setting) !== null) return settledBoth(conflict('record_invalid'));
          if (DECIDING_PHASES.has(String(item.value['phase']))) decides = true;
          unchained = { kind: 'evidence', record: item.value as unknown as EvidenceBody };
        } else {
          if (item.key !== `${OUTBOX_PREFIX}${String(item.value['eventId'])}`) return settledBoth(conflict('record_invalid'));
          unchained = { kind: 'event', event: item.value };
        }
        // Lone surrogates make canonical JSON throw (RFC 8785 §3.2.2.2): record_invalid.
        prepared.push(prepareRecord(unchained, setting.alg));
        payload += frameBound(item.bytes + 64);
      }
    } catch {
      return settledBoth(conflict('record_invalid'));
    }
    if (payload > MAX_PAYLOAD_BYTES) return settledBoth(conflict('batch_too_large'));

    let resolve!: (result: CommitResult) => void;
    let reject!: (error: unknown) => void;
    const durable = new Promise<CommitResult>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    durable.catch(() => undefined);
    const queued: QueuedBatch = {
      slots: [],
      specials: [],
      durable: opts.durable !== false,
      queuedAt: timer(),
      onLate: opts.onLate,
      settled: false,
      timedOut: false,
      timer: undefined,
      resolve,
      reject,
    };
    for (const item of ordered) {
      if (item.kind !== 'state') {
        queued.slots.push({ kind: item.kind, key: item.key, value: item.kind === 'event' ? { ...item.value, seq: 0 } : item.value });
        queued.specials.push(item.key);
        pendingSpecial.set(item.key, { batch: queued, token: (nextToken -= 1) });
      } else {
        const write: PendingWrite = { batch: queued, token: (nextToken -= 1), value: item.value };
        queued.slots.push({ kind: 'state', key: item.key, write });
        const writes = pending.get(item.key);
        if (writes === undefined) pending.set(item.key, [write]);
        else writes.push(write);
      }
      if (item.value !== null) {
        metrics.sizes.add(item.bytes);
        if (item.bytes > NEAR_CAP) metrics.nearCap += 1;
      }
    }
    if (queued.durable) {
      // Armed before the writer has the batch; settling it (done, fail) clears this timer first.
      queued.timer = setTimeout(() => {
        queued.settled = true;
        queued.timedOut = true;
        metrics.durableTimeouts += 1;
        resolve(conflict('durable_timeout'));
      }, timeoutMs);
      queued.timer.unref();
    }
    const entry: WriterEntry = {
      records: prepared,
      keys: new Set([...Object.keys(batch.expect ?? {}), ...Object.keys(batch.put)]),
      durable: queued.durable,
      decides,
      notAfter: batch.notAfter,
      bytes: payload,
      done: (records, at) => done(queued, records, at),
      fail: (failure) => fail(queued, failure),
    };
    writer!.enqueue(entry);
    return { queued: Promise.resolve(OK), durable };
  };

  const commit = async (batch: CommitBatch, opts: CommitOptions = {}): Promise<CommitResult> => {
    if (state !== 'open') throw notOpen();
    const { queued, durable } = commitQueued(batch, opts);
    if (opts.onQueued !== undefined) {
      const onQueued = opts.onQueued;
      queued.then(onQueued, () => undefined);
    }
    const result = await (opts.durable === false ? queued : durable);
    return result.ok ? OK : result;
  };

  // ─── Opening ──────────────────────────────────────────────────────────────

  const lockForStartup = async (): Promise<void> => {
    const limit = options.startupLockTimeoutMs ?? STARTUP_LOCK_TIMEOUT_MS;
    const start = timer();
    while (!locks.tryExclusive('write')) {
      if (timer() - start >= limit) throw new Error(startupLockRefusal(limit));
      await delay(options.lockRetryMs ?? 5);
    }
  };

  /** A torn-tail repair whose `gap` record a crash lost (19-04's double fault): the journal ends where the cut was. */
  const lostGap = async (afterSeq: number): Promise<GapInput | null> => {
    const listDir = options.listDir ?? ((dir: string) => readdir(dir));
    const dir = join(options.dir, 'quarantine');
    let names: readonly string[];
    try {
      names = await listDir(dir);
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return null;
      throw err;
    }
    const pattern = new RegExp(`^torn-${afterSeq + 1}-(\\d+)\\.bin$`);
    const found = names.filter((name) => pattern.test(name)).sort((a, b) => Number(pattern.exec(a)![1]) - Number(pattern.exec(b)![1]));
    const name = found[found.length - 1];
    if (name === undefined) return null;
    const { size } = await fileOps.stat(join(dir, name));
    return { phase: 'gap', cause: 'torn_tail', lastGoodSeq: afterSeq, discardedBytes: size, quarantineFile: `quarantine/${name}` };
  };

  const open = async (): Promise<RecoveryReport> => {
    if (state !== 'new') throw new Error('MCPack: internal: the journal store was already opened.');
    state = 'opening';
    let failedOpen = true;
    try {
      await lockForStartup();
      try {
        await fileOps.stat(path);
      } catch (err) {
        if (errorCode(err) !== 'ENOENT') throw err;
        await fileOps.close(await createFileDurably(fileOps, path));
      }

      // Recovery: the view, the high-water mark, and the journal's writers and generations.
      let maxGeneration: number | null = null;
      let fingerprintAtMax: string | null = null;
      let maxWriter = 0;
      const onBatch = (batch: RecoveredBatch): void => {
        clock.observe(batch.header.time);
        noteBatch(batch.offset, batch.header.firstSeq, batch.header.count);
        batch.records.forEach((record, index) => {
          applyRecorded(record, batch.offset, index);
          options.startupCheck?.observe(record);
          if (record.kind !== 'writer') return;
          const w = record as WriterRecord;
          maxWriter = Math.max(maxWriter, w.writer);
          if (w.generation !== null && (maxGeneration === null || w.generation >= maxGeneration)) {
            maxGeneration = w.generation;
            fingerprintAtMax = w.fingerprint;
          }
        });
      };
      const result = await recover(path, fileOps, { onBatch, now: options.wallNow ?? Date.now });

      // ADR-001 §4.7 item 10: before this copy writes anything (T-M10's startup form).
      const mine = identity.generation;
      if (mine !== null && maxGeneration !== null) {
        if (mine < maxGeneration) throw new Error(lowerGenerationRefusal(mine, maxGeneration));
        if (mine === maxGeneration && fingerprintAtMax !== identity.fingerprint) throw new Error(sameGenerationRefusal(mine));
      }
      if (result.setting !== null && !sameSetting(result.setting, setting)) throw new Error(settingMismatchRefusal(result.setting, setting));
      const gap = result.gap ?? (result.status === 'clean' ? await lostGap(result.headSeq) : null);
      // 19-13: the checkpoint store's latest, compared before this copy writes (ADR-001 §4.5 step 2).
      options.startupCheck?.verify({ status: result.status, headSeq: result.headSeq, evidenceSeq: result.evidenceSeq });

      writerNumber = Math.max(result.maxWriter ?? 0, maxWriter) + 1;
      if (writerNumber > MAX_WRITER) throw new Error('MCPack: the journal has run out of writer numbers; compact or restore it.');
      fd = await fileOps.open(path, 'r+');
      writer = new JournalWriter({
        fd,
        fileOps,
        locks,
        chain: result.chain,
        writer: writerNumber,
        offset: result.bytes,
        clock,
        idleFlushMs: options.idleFlushMs,
        lockRetryMs: options.lockRetryMs,
        timer,
        observer: {
          flushed(lockWaitMs, flushMs) {
            metrics.flushes += 1;
            metrics.lockWait.add(lockWaitMs);
            metrics.flush.add(flushMs);
          },
        },
      });

      // The startup batch: the first checkpoint, a gap, this copy's writer record.
      const now = clock.now();
      const records: UnchainedRecord[] = [];
      if (result.status === 'empty') {
        const first = buildGateEvidence({ ts: now, phase: 'checkpoint', decisionId: `cp_${randomId()}`, policyHash: options.policyHash, reason: 'first', nextHash: setting });
        records.push({ kind: 'evidence', record: first });
      }
      if (gap !== null) {
        records.push({ kind: 'evidence', record: buildGateEvidence({ ts: now, decisionId: `gap_${randomId()}`, policyHash: options.policyHash, ...gap }) });
      }
      records.push({
        kind: 'writer',
        ts: now,
        writer: writerNumber,
        writerId: `wr_${randomId()}`,
        generation: identity.generation,
        fingerprint: identity.fingerprint,
        manifest: identity.manifest,
        mode: identity.mode,
        mcpack: mcpackVersion(),
        node: process.version,
      });
      let startupFailure: EntryFailure | undefined;
      await writer.writeLocked([
        {
          records: records.map((record) => prepareRecord(record, setting.alg)),
          keys: new Set(),
          durable: true,
          decides: false,
          notAfter: undefined,
          bytes: 0,
          done: (written, at) => {
            written.forEach((record, i) => {
              applyRecorded(record, at.batchOffset, at.firstIndex + i);
              options.startupCheck?.observe(record);
            });
            noteBatch(at.batchOffset, seqOf(written[0]!), written.length);
          },
          fail: (failure) => {
            startupFailure = failure;
          },
        },
      ]);
      if (startupFailure !== undefined) {
        throw startupFailure.kind === 'failed'
          ? startupFailure.error
          : new Error(`MCPack: internal: the journal refused this copy's startup batch (${startupFailure.conflict}).`);
      }
      state = 'open';
      failedOpen = false;
      return Object.freeze({
        records: writer.chain.records,
        epoch: writerNumber,
        configGeneration: identity.generation ?? 0,
        configFingerprint: identity.fingerprint as Digest,
        tornTailBytes: gap?.discardedBytes ?? 0,
        ...(gap === null ? {} : { quarantineFile: gap.quarantineFile }),
      });
    } finally {
      // A copy whose startup write failed keeps the lock (the failed state); a refusal releases it.
      if (writer?.failure === null || writer === undefined) locks.release('write');
      if (failedOpen) {
        state = 'new';
        if (fd !== undefined) await fileOps.close(fd).catch(() => undefined);
        fd = undefined;
        writer = undefined;
      }
    }
  };

  // ─── The store ────────────────────────────────────────────────────────────

  async function* scan(prefix: string, opts: ScanOptions = {}): AsyncIterable<readonly [string, Versioned<unknown>]> {
    ensureOpen();
    const keys = new Set<string>();
    for (const key of view.keys()) if (key.startsWith(prefix)) keys.add(key);
    for (const key of pending.keys()) if (key.startsWith(prefix)) keys.add(key);
    for (const key of evidence.keys()) if (key.startsWith(prefix)) keys.add(key);
    for (const key of outbox.keys()) if (key.startsWith(prefix)) keys.add(key);
    const sorted = [...keys].sort();
    let left = opts.limit ?? sorted.length;
    for (const key of sorted) {
      if (left <= 0) return;
      const entry = await read(key);
      if (entry === undefined) continue;
      left -= 1;
      yield [key, entry] as const;
    }
  }

  const readAfter = async (seq: number, opts: { readonly limit?: number } = {}): Promise<readonly JournalRecord[]> => {
    ensureOpen();
    const limit = opts.limit ?? 1024;
    const out: JournalRecord[] = [];
    // The first batch that ends after `seq`.
    let lo = 0;
    let hi = batches.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const b = batches[mid]!;
      if (b.firstSeq + b.count - 1 > seq) hi = mid;
      else lo = mid + 1;
    }
    for (let i = lo; i < batches.length && out.length < limit; i += 1) {
      for (const frame of await readFrames(batches[i]!.offset)) {
        const decoded = decodeRecord(frame);
        if (!decoded.ok) throw new Error('MCPack: internal: a durable journal record no longer decodes.');
        if (seqOf(decoded.record) > seq && out.length < limit) out.push(decoded.record);
      }
    }
    return out;
  };

  const close = async (): Promise<void> => {
    if (state === 'closed') return;
    const wasOpen = state === 'open';
    state = 'closed';
    if (!wasOpen) return;
    await writer!.drain();
    await fileOps.close(fd!).catch(() => undefined);
  };

  return {
    durability: 'durable' as const,
    sharing: 'host' as const,
    clock,
    open,
    async get<T>(key: string): Promise<Versioned<T> | undefined> {
      ensureOpen();
      return (await read(key)) as Versioned<T> | undefined;
    },
    commit,
    commitQueued,
    scan,
    readAfter,
    close,
    get writerNumber() {
      return writerNumber;
    },
    get headSeq() {
      return headSeq;
    },
    journalMetrics(): JournalMetrics {
      return {
        state: fileOps.state === 'failed' || writer?.failure != null ? 'failed' : 'ok',
        headSeq,
        bytes: writer?.offset ?? 0,
        flushes: metrics.flushes,
        flushP99Ms: round3(metrics.flush.p99()),
        lockWaitP99Ms: round3(metrics.lockWait.p99()),
        durableWaitP99Ms: round3(metrics.durableWait.p99()),
        durableTimeouts: metrics.durableTimeouts,
        conflicts: { ...metrics.conflicts },
        compactions: 0,
        lastCompactionAt: null,
        keptFile: false,
      };
    },
    recordMetrics() {
      return { sizeP99Bytes: metrics.sizes.p99(), nearCap: metrics.nearCap };
    },
  };
}
