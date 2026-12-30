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
 * delete, a recreate or a restart. With `onDisk`, a read leaves the queued
 * writes out, and a commit that puts nothing waits for those it expects
 * ({@link StateStore}); both flush what another copy appended and may not have
 * flushed ({@link FileStateStore.untilOnDisk}). So an agent, an approver and a
 * webhook are told only what is on disk, whichever copy wrote it.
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
 * `queued`, and `onLate` or `onLost` says how it ended), and calls `onQueued` on the way, which is how the pipeline ends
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
 * what it reserved stays charged; if it fails later, `onLost` runs.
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
 * **Several copies** (19-08; ADR-001 §4.7). Every copy of a deployment opens
 * the same journal. Each flush takes the write lock with the wait strategy
 * ({@link WriteLock}), catches up on the batches other copies appended
 * (`catch-up.ts`: validated as recovery validates them, a dead writer's torn
 * tail repaired and its `gap` written first), applies them to the durable
 * view, and only then lets the writer take the queue. A queued batch whose
 * `expect` another copy's batch made stale fails, with every later queued
 * batch of this copy that touched one of its keys (D-19-09's cascade); they
 * answer `version:<key>` (every caller reads again and retries, stages 6–9
 * for a reservation) and count as `conflicts.crossCopy`. `get` and `scan`
 * with `fresh` catch up first without the lock: complete, valid batches only,
 * never a repair; uncontended, that is one `stat`. A plain `get` that finds
 * nothing does the same before answering: a stale hit only makes a later
 * commit conflict, but a stale miss would refuse what another copy just made
 * (a plan, a hold).
 *
 * **What is on disk** (Phase 22). Catch-up without the lock reads another
 * copy's batch as soon as it is appended, before that copy's `fsync`; if both
 * lose their power then, the batch is gone and its numbers are used again.
 * {@link FileStateStore.onDiskSeq} is how far this copy knows better, by any of:
 * - its own `fsync` of the file succeeded after it had read that far (a flush,
 *   or {@link FileStateStore.flushRead}, which the drain asks for, and
 *   {@link FileStateStore.untilOnDisk} for what is about to be told);
 * - the copy that wrote a batch wrote another one after it: a copy appends
 *   again only once its `fsync` succeeded. Another copy's later batch proves
 *   less: the lock is also free when the first copy died before its `fsync`;
 * - the file opens with a snapshot: a compaction flushes the journal it
 *   replaces, so everything before the snapshot is on disk.
 * What is in a file that replaced the journal counts only once its name is on
 * disk too: until then a power cut brings the old file back. The copy that put
 * it there may have died before it flushed the directory, so a copy that
 * follows it flushes the directory before it writes there.
 *
 * **The failed state** (ADR-001 §4.4, §4.8): besides a failed write or
 * `fsync`, a catch-up that finds damage other than a torn tail (a forged line
 * whose chain link is wrong, T-J1), a batch under this copy's own writer
 * number that it didn't write (T-J3), a journal shorter than what this copy
 * read, a batch of a newer journal format, or a changed hash setting. The
 * copy keeps (or takes) the write lock.
 *
 * **Generations** (ADR-001 §4.7 item 10): a `writer` record with a higher
 * generation, read while catching up, is reported once
 * ({@link FileStoreOptions.onSuperseded}); the assembly drains the copy.
 *
 * **The gate's time across copies** (D-19-18; 19-14). Recovery and every
 * catch-up `observe` each batch header time, so a copy's gate time is never
 * below any time a copy wrote, and the writer stamps a header only after
 * catching up under the lock, so header times never decrease. A `clock`
 * reset record (an operator's `mcpack journal clock-reset`, FU-07) lowers the
 * gate clock to the reset's time ({@link GateClock.reset}) wherever the store
 * meets it: at recovery, in catch-up, and when this copy's own batch holding
 * it is written. Its batch carries the old mark; the batch after it may carry
 * a lower time, which the verifier accepts only there (§2.1).
 *
 * @since v2.0 (Phase 19)
 */
import { randomBytes } from 'node:crypto';
import { fstatSync, readFileSync, statSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalise } from '../canonical.js';
import type { GateMode, StartEvidence } from '../contracts.js';
import { PERSISTED_LIMITS } from '../contracts.js';
import type { Digest } from '../crypto/digest.js';
import { isFencedBatch } from '../evidence/buffer.js';
import type { Checkpoint } from '../evidence/sink.js';
import { SampleWindow, round3 } from '../metrics.js';
import type { MCPackMetrics } from '../metrics.js';
import { createGateClock } from '../state/memory-store.js';
import type { GateClock } from '../state/memory-store.js';
import { assertStateKeys, buildGateEvidence, EVIDENCE_PREFIX, evidenceKey, OUTBOX_PREFIX, UNCHAINED } from '../state/records.js';
import type {
  CommitBatch,
  CommitOptions,
  CommitResult,
  EvidenceRecord,
  HashSetting,
  KeyRead,
  ReadOptions,
  RecoveryReport,
  ScanOptions,
  StateStore,
  TwoPhaseCommit,
  Versioned,
} from '../state/store.js';
import { catchUpFresh, catchUpLocked, closeBoth, nodeJournalStat } from './catch-up.js';
import type { CatchUpOptions, JournalCursor, JournalStat } from './catch-up.js';
import { CARRIED_KEY, evidenceTagMismatch, methodRank, prepareRecord, sameSetting, zeroDigest } from './chain.js';
import type { EvidenceBody, PreparedRecord, SettingChange, UnchainedRecord } from './chain.js';
import {
  buildSnapshot,
  checkBeforeJournal,
  COMPACTION_KEY,
  continues,
  JOURNAL_CHAIN_OPTIONS,
  journalLostMessage,
  KEPT_FILE,
  KEPT_FILE_UNKNOWN_LINE,
  KEPT_FILE_UNRECORDED_LINE,
  keptFileDeadline,
  keptFileNotDeletedLine,
  keptFileSetAsideLine,
  keptFileStanding,
  KeptFileUnreadableError,
  lastKeptRecord,
  lostCompactionState,
  readCompactionRecord,
  readRetiredRecord,
  readWritersRecord,
  RETIRED_KEY,
  SEALED_PREFIXES,
  draftSnapshot,
  sealSnapshot,
  SNAPSHOT_TEMP_FILE,
  WRITERS_KEY,
  WritersTally,
} from './compaction.js';
import type { CompactionStatus, CompactOptions, CompactOutcome, KeptFileStanding, OpeningRestatement, RetiredRecord, SnapshotDraft, SnapshotOnDisk } from './compaction.js';
import { createFileDurably, linkDurably, renameDurably } from './dir.js';
import { JournalFailedError } from './fileops.js';
import type { FileOps, JournalFailure } from './fileops.js';
import { checkRecordShape, decodeHeader, decodePayload, FRAME_PREFIX_BYTES, HEADER_BYTES, MAX_FRAME_BYTES, MAX_PAYLOAD_BYTES, MAX_RECORDS, MAX_WRITER } from './format.js';
import type { JournalRecord, WriterRecord } from './format.js';
import type { LockProvider } from './locks.js';
import { createRecordSizes } from './sizes.js';
import { recover } from './recover.js';
import type { GapInput, RecoveredBatch } from './recover.js';
import { createWriteLock } from './wait.js';
import type { WriteLock } from './wait.js';
import { frameBound, JournalWriter } from './writer.js';
import type { EntryFailure, WriterEntry, WrittenAt } from './writer.js';

/** The journal file in the journal directory (§1). @since v2.0 (Phase 19) */
export const JOURNAL_FILE = 'journal';

/** The durable-wait timeout's default (§6.1; D-19-11). @since v2.0 (Phase 19) */
export const DEFAULT_DURABLE_WAIT_TIMEOUT_MS = 2_000;

/**
 * How long after catch-up last applied another copy's batch this copy counts
 * it as active, for the writer's fairness yield (19-08), on the gate clock. A
 * copy that has never caught up on another copy's batch is alone, and never
 * yields.
 *
 * @since v2.0 (Phase 19)
 */
export const OTHERS_ACTIVE_MS = 5_000;

/** How long startup waits for the write lock before refusing. @since v2.0 (Phase 19) */
export const STARTUP_LOCK_TIMEOUT_MS = 10_000;


/**
 * The state key of an operator's clock reset request (19-14; FU-07; board Q8
 * (a); 19-FORMAT-DRAFT §2.3, MCPack's own `mcpack/` keys, **[INTERNAL]**):
 * `mcpack journal clock-reset` writes it, with every copy stopped, and the
 * next copy to start processes it.
 *
 * @since v2.0 (Phase 19)
 */
export const CLOCK_RESET_KEY = 'mcpack/clock-reset';

/**
 * The value under {@link CLOCK_RESET_KEY} **[INTERNAL]**.
 *
 * @since v2.0 (Phase 19)
 */
export interface ClockResetRequest {
  readonly v: 1;
  /** The system clock when the operator ran the command, whole ms since the epoch. */
  readonly requestedAt: number;
  /** The journal's high-water mark then: the gate's time every copy restored. */
  readonly highWater: number;
  /** Null until a copy processed it: then when (the reset's system-clock time) and its `clock` record's decision ID. */
  readonly processed: { readonly at: number; readonly decisionId: string } | null;
}

/**
 * Whether `value` is a {@link ClockResetRequest} no copy has processed yet.
 *
 * @since v2.0 (Phase 19)
 */
export function isPendingClockReset(value: unknown): value is ClockResetRequest {
  return (
    isObject(value) &&
    value['v'] === 1 &&
    Number.isSafeInteger(value['requestedAt']) &&
    Number.isSafeInteger(value['highWater']) &&
    value['processed'] === null
  );
}

/**
 * The system-clock time a `clock` reset record in `values` resets the gate's
 * time to (its `wall`; the last one, if a batch held several), or undefined
 * when none does (19-14). `values` are evidence records as committed or as
 * read from the journal.
 */
function resetWallOf(values: Iterable<unknown>): number | undefined {
  let wall: number | undefined;
  for (const value of values) {
    if (!isObject(value) || value['phase'] !== 'clock') continue;
    const clock = value['clock'];
    if (isObject(clock) && clock['event'] === 'reset' && typeof clock['wall'] === 'number') wall = clock['wall'];
  }
  return wall;
}

/** The evidence records of a batch read from the journal. */
function* evidenceOf(records: readonly JournalRecord[]): Iterable<unknown> {
  for (const record of records) if (record.kind === 'evidence') yield record.record;
}

/**
 * The time a batch's `clock` reset record resets the gate's time to (its
 * `wall`), or undefined when the batch holds none (19-14). Recovery, catch-up
 * and the offline tools (`readChain`) read the journal's time with it.
 *
 * @since v2.0 (Phase 19)
 */
export function clockResetIn(records: readonly JournalRecord[]): number | undefined {
  return resetWallOf(evidenceOf(records));
}

/**
 * Gate records the journal writes itself (a deployment's first checkpoint, a
 * repaired tail's gap, later switches and compaction, a proxy copy's start): never committed by a
 * caller, so never keyed state; {@link FileStateStore.readAfter} has them.
 */
const JOURNAL_PHASES: ReadonlySet<string> = new Set(['checkpoint', 'gap', 'alarm_gap', 'start']);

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
  readonly mode: GateMode;
  /**
   * The separate-OS-user check as this copy ran it (21A-10; §1.6). Without it the record reports what a start that
   * ran no check would: `{ checked: false, failed: [] }` in watch, `{ checked: true, failed: [] }` in enforce.
   */
  readonly enforcement?: { readonly checked: boolean; readonly failed: readonly string[] };
  /**
   * Proxy mode (21D): the tool servers this copy started itself and the statements its operator gave, for the `start`
   * evidence record written in one batch with the `writer` record. Without it (build and wrap mode) none is written.
   */
  readonly start?: Pick<StartEvidence, 'stdioServers' | 'declaration'>;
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
  /**
   * 19-07's retry interval for the write lock. Unused since 19-08: the wait
   * strategy ({@link FileStoreOptions.writeLock}) decides how a copy waits.
   * Accepted so 19-07's callers stay valid.
   */
  readonly lockRetryMs?: number;
  /** Default {@link STARTUP_LOCK_TIMEOUT_MS}. */
  readonly startupLockTimeoutMs?: number;
  /** The write lock with the wait strategy (19-08); default {@link createWriteLock} over {@link locks}. */
  readonly writeLock?: WriteLock;
  /** How catch-up reads the journal path's identity and size; default `fs.statSync` (`catch-up.ts`). */
  readonly stat?: JournalStat;
  /** How long `close` waits for a busy write lock before giving up what is still queued; default the durable-wait timeout. */
  readonly closeTimeoutMs?: number;
  /**
   * Records another copy wrote, as catch-up applies them, batch by batch
   * (19-08): the analytics view's catch-up (19-11, `applyJournal`). Never
   * this copy's own records.
   */
  readonly onCaughtUp?: (records: readonly JournalRecord[]) => void;
  /** A `writer` record with a higher configuration generation than this copy's was read (ADR-001 §4.7 item 10); once per higher value. */
  readonly onSuperseded?: (generation: number) => void;
  /** Catch-up repaired a dead writer's torn tail and wrote its `gap` record (`metrics().evidence.gapRecords`). */
  readonly onGap?: () => void;
  /** The operator log for why this copy entered the failed state in catch-up; default `console.error`. */
  readonly log?: (line: string) => void;
  /**
   * Each flush's and each exclusive section's (compaction's) moments on {@link timer}: ready to wait, the lock
   * taken, the lock released, and which it was (tests: MC-5's overtakes).
   */
  readonly flushStamps?: (waitStart: number, acquired: number, released: number, kind: 'flush' | 'exclusive') => void;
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
  /**
   * Runs after `startupCheck.verify`, under the write lock and before this copy writes anything, and refuses startup by
   * throwing (21C contracts §6.3). A serving copy that reads this copy's `writer` record may drain and exit, so a refusal
   * that comes from the state has to come before it. `setting` is the journal's: before a startup switch, the one it replaces.
   */
  readonly checkState?: (state: Pick<StateStore, 'get' | 'scan'>, setting: HashSetting) => Promise<void>;
}

/**
 * What {@link FileStoreOptions.startupCheck} gets (19-13).
 *
 * @since v2.0 (Phase 19)
 */
export interface StartupCheck {
  observe(record: JournalRecord): void;
  /**
   * `beforeJournal`: the latest checkpoint predates the journal's first record (a compaction snapshot) and the
   * kept file, a direct link or an `alarm_gap` verified the stretch (19-15, {@link checkBeforeJournal}).
   */
  verify(recovered: {
    readonly status: 'empty' | 'clean' | 'repaired';
    readonly headSeq: number;
    readonly evidenceSeq: number;
    readonly beforeJournal?: boolean;
  }): void;
  /** The store's latest checkpoint, read before the journal opened (19-15: compared with a kept file). */
  readonly latest?: Checkpoint | null;
}

/**
 * `metrics().journal` without the startup probe, which the assembly adds, and with `exclusive`: the writer's
 * exclusive sections (19-15's compaction), which hold the write lock as a flush does. Internal: not in
 * `metrics()`, whose journal section names its fields.
 *
 * @since v2.0 (Phase 19)
 */
export type JournalMetrics = Omit<NonNullable<MCPackMetrics['journal']>, 'fsyncProbe'> & {
  readonly exclusive: { readonly holds: number; readonly maxHoldMs: number; readonly maxLockWaitMs: number };
};

/**
 * The file store (module comment).
 *
 * @since v2.0 (Phase 19)
 */
export interface FileStateStore extends StateStore {
  readonly durability: 'durable';
  readonly sharing: 'host';
  /**
   * Open (module comment). `switching` (19-15): the caller holds the presence
   * lock exclusively, so a journal under another hash setting opens for the
   * startup switch ({@link FileStateStore.announceSwitch}); without it, such a
   * journal throws {@link SwitchNeededError}, or the one-way refusal.
   */
  open(options?: { readonly switching?: boolean }): Promise<RecoveryReport>;
  /** The gate clock its `notAfter` checks and batch headers use. */
  readonly clock: GateClock;
  commit(batch: CommitBatch, opts?: CommitOptions): Promise<CommitResult>;
  /** Validate and queue; `queued` and `durable` settle as {@link TwoPhaseCommit} says. */
  commitQueued(batch: CommitBatch, opts?: CommitOptions): TwoPhaseCommit;
  scan(prefix: string, opts?: ScanOptions): AsyncIterable<readonly [string, Versioned<unknown>]>;
  /**
   * Durable records after `seq`, in order, at most `limit` (default 1,024), with their chain fields (D-19-16). With
   * `fresh`, what an earlier read found out about `journal.kept` isn't used: the file is looked at again. A copy that
   * a catch-up stopped refuses a `fresh` read: its view may lack what the files hold.
   */
  readAfter(seq: number, opts?: { readonly limit?: number; readonly fresh?: boolean }): Promise<readonly JournalRecord[]>;
  /** This copy's writer number once open, else null. */
  readonly writerNumber: number | null;
  /** The last durable seq this copy knows: its own batches and those it caught up on. */
  readonly headSeq: number;
  /** Catch up on other copies' batches now, without the write lock (what `fresh` reads do first; 19-08). */
  catchUp(): Promise<void>;
  /**
   * Flush every batch queued now, `durable: false` ones included, without closing (20-11a: a shutdown's final
   * drain reads only durable records). Resolves at once when the store isn't open or the journal failed.
   */
  flush(): Promise<void>;
  /** The last seq this copy knows to be on disk (module comment, "What is on disk"); it may know less than is true. */
  readonly onDiskSeq: number;
  /**
   * `fsync` the journal as this copy has read it, other copies' batches included, so that {@link onDiskSeq} is at least
   * the {@link headSeq} of the call. It takes no lock, and no commit waits for it: it has a descriptor of its own, so
   * that it and a commit's `fsync` both hear of an error. A failed `fsync` is a failed write's
   * (module comment, "The failed state"): it rejects, and this copy stops, for a later one could succeed without the
   * bytes the kernel dropped.
   */
  flushRead(): Promise<void>;
  /**
   * Whether the record at `seq`, which this copy has read, is on disk, before somebody outside is told of it. Known: at
   * once. Else after a {@link flushRead}, which every caller of that moment shares; false when that isn't done within the
   * durable wait. Rejects when the flush failed, or the store closed.
   */
  untilOnDisk(seq: number): Promise<boolean>;
  /** The highest configuration generation read above this copy's, or null (ADR-001 §4.7 item 10). */
  readonly supersededBy: number | null;
  journalMetrics(): JournalMetrics;
  /** Sizes of the records committed (`metrics().records`). */
  recordMetrics(): { readonly sizeP99Bytes: number; readonly nearCap: number };
  // ─── Compaction (19-15) ─────────────────────────────────────────────────────
  /** The compaction triggers' inputs. */
  compactionStatus(): CompactionStatus;
  /** Compact now, under the write lock (`compaction.ts`). */
  compact(options: CompactOptions): Promise<CompactOutcome>;
  /**
   * Delete the kept file of the compaction whose restatement is at
   * `expectedRestatementSeq`, and `fsync` the directory: under the write lock,
   * after catching up, and only while `mcpack/compaction` still names that
   * compaction with `kept: null` (I-1, `compaction.ts`) and the file is that
   * compaction's. False when there was none, or when the file is left.
   */
  deleteKeptFile(expectedRestatementSeq: number): Promise<boolean>;
  /** Free bytes on the journal's filesystem. */
  freeBytes(): Promise<number>;
  // ─── The startup switch (19-15) ──────────────────────────────────────────────
  /** The setting this copy writes under now: the journal's until a startup switch's announcement, then the configured one. */
  readonly activeSetting: HashSetting;
  /** The setting this copy was configured with (`FileStoreOptions.setting`). */
  readonly configuredSetting: HashSetting;
  /** Opened with `switching` and the switch's writer record not yet written. */
  readonly switchPending: boolean;
  /** The key IDs the journal retired, as of this copy's view. */
  retiredKeys(): { readonly content: ReadonlySet<string>; readonly principal: ReadonlySet<string> };
  /**
   * The announcing batch (ADR-004 decision 9, steps 1–2): the `carried` list
   * (or null to leave it), the retired key IDs, and the `switch` checkpoint
   * naming the configured setting, under the old setting. Resolves once it is
   * on disk; from then this copy writes under the configured setting.
   */
  announceSwitch(input: { readonly carried: Readonly<Record<string, HashSetting>> | null }): Promise<void>;
  /**
   * The payload bytes the announcement of `carried` needs at most, and with it
   * the first batch of the compaction that restates the list later: the
   * announcement's records and one more of a full frame, which is the
   * `restatement` checkpoint there, or a repaired tail's `gap` record here.
   * Over {@link MAX_PAYLOAD_BYTES}, one of them couldn't be written. Throws
   * when the retired key IDs don't fit their record: that one has no longer frame.
   */
  switchBytes(carried: Readonly<Record<string, HashSetting>> | null): number;
  /** The switch's last step: this copy's `writer` record, with its `start` record in proxy mode, once the announcement is acknowledged. */
  writeWriterRecord(): Promise<void>;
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

/**
 * The journal's hash setting differs from this copy's (19-15): a switch is
 * needed, which runs only with every other copy stopped ({@link SwitchNeededError}).
 * Kept for the message of a store opened without the switch.
 *
 * @since v2.0 (Phase 19)
 */
export function settingMismatchRefusal(journal: HashSetting, mine: HashSetting): string {
  return (
    `MCPack: the journal's hash setting is ${journal.alg} with content key "${journal.contentKeyId}" and principal key ` +
    `"${journal.principalKeyId}", but this copy's is ${mine.alg} with "${mine.contentKeyId}" and "${mine.principalKeyId}": ` +
    'a hash or key switch, which needs every other copy of this deployment stopped.'
  );
}

/**
 * §11.1 "Switch with copies running" **[DOCUMENTED]** (ADR-001 §4.7 item 10).
 *
 * @since v2.0 (Phase 19)
 */
export const SWITCH_NEEDS_ALONE =
  'MCPack: a hash or key switch needs every other copy of this deployment stopped. Stop them (for a desktop client, quit it) and start again.';

/** A switch refused because the key IDs ever retired, never forgotten, don't fit their one record **[DOCUMENTED]**. */
const retiredTooLargeMessage = (bytes: number): string =>
  `MCPack: the key switch would add to a list of retired key IDs that is full (${bytes.toLocaleString('en-US')} bytes; the limit is ` +
  `${MAX_FRAME_BYTES.toLocaleString('en-US')}). The switch changed nothing. Keep the current keys. See docs/journal.md ("Switching keys or the hash method").`;

/**
 * A switch to a weaker method (ADR-004 decision 9, one-way; CP-4) **[DOCUMENTED]**.
 *
 * @since v2.0 (Phase 19)
 */
export function weakerMethodRefusal(journal: HashSetting, mine: HashSetting): string {
  return (
    `MCPack: this copy's hash method is ${mine.alg}, weaker than the journal's ${journal.alg}: hash method switches are one-way ` +
    `(sha256, then sha384, then sha512). Start with ${journal.alg} or a stronger method.`
  );
}

/**
 * A retired key ID made active again (ADR-004 decision 9; CP-4; a copy started with the old setting after a
 * switch) **[DOCUMENTED]**.
 *
 * @since v2.0 (Phase 19)
 */
export function retiredKeyRefusal(purpose: 'content' | 'principal', keyId: string, journal: HashSetting): string {
  const active = purpose === 'content' ? journal.contentKeyId : journal.principalKeyId;
  return (
    `MCPack: this copy's active ${purpose} key "${keyId}" was retired by an earlier switch, and a retired key ID is never active again. ` +
    `The journal's active ${purpose} key is "${active}": start with it, or with a new key ID.`
  );
}

/**
 * Thrown by {@link FileStateStore.open} when the journal's hash setting differs
 * from this copy's and the switch is allowed one-way (19-15): the caller
 * takes the presence lock exclusively and opens again with `switching`.
 * Nothing was written.
 *
 * @since v2.0 (Phase 19)
 */
export class SwitchNeededError extends Error {
  readonly code = 'MCPACK_SWITCH_NEEDED';
  readonly journal: HashSetting;
  readonly mine: HashSetting;

  constructor(journal: HashSetting, mine: HashSetting) {
    super(settingMismatchRefusal(journal, mine));
    this.name = 'SwitchNeededError';
    this.journal = journal;
    this.mine = mine;
  }
}

/**
 * The key IDs a journal retired (ADR-004 decision 9): every ID a switch in its
 * history moved away from, plus the {@link RETIRED_KEY} record a snapshot
 * restates.
 *
 * @since v2.0 (Phase 19)
 */
export function retiredKeyIds(history: readonly SettingChange[], restated: RetiredRecord): { readonly content: Set<string>; readonly principal: Set<string> } {
  const content = new Set(restated.content);
  const principal = new Set(restated.principal);
  for (let i = 1; i < history.length; i += 1) {
    const before = history[i - 1]!.setting;
    const after = history[i]!.setting;
    if (before.contentKeyId !== after.contentKeyId) content.add(before.contentKeyId);
    if (before.principalKeyId !== after.principalKeyId) principal.add(before.principalKeyId);
  }
  return { content, principal };
}

/**
 * Why switching from `journal` to `mine` is refused (one-way, CP-4), or null.
 *
 * @since v2.0 (Phase 19)
 */
export function switchRefusal(journal: HashSetting, mine: HashSetting, retired: { readonly content: ReadonlySet<string>; readonly principal: ReadonlySet<string> }): string | null {
  if (methodRank(mine.alg) < methodRank(journal.alg)) return weakerMethodRefusal(journal, mine);
  if (mine.contentKeyId !== journal.contentKeyId && retired.content.has(mine.contentKeyId)) return retiredKeyRefusal('content', mine.contentKeyId, journal);
  if (mine.principalKeyId !== journal.principalKeyId && retired.principal.has(mine.principalKeyId)) return retiredKeyRefusal('principal', mine.principalKeyId, journal);
  return null;
}

/** Startup couldn't take the write lock in time. @since v2.0 (Phase 19) */
export function startupLockRefusal(ms: number): string {
  return (
    `MCPack: the journal's write lock stayed busy for ${ms / 1000} s at startup: another process holds it ` +
    '(a copy in the failed state keeps it until it exits). Stop it, or start again once it is free.'
  );
}

/**
 * Why catch-up put this copy in the failed state (19-08), as the
 * `JournalFailure.code` of the {@link JournalFailedError} the copy then
 * answers with, so a gated call gets D9's `journal.failed`:
 * - `JOURNAL_DAMAGED`: damage other than a torn tail (a forged line, T-J1);
 * - `JOURNAL_SHRANK`: the file lost bytes this copy had applied;
 * - `JOURNAL_NEWER_FORMAT`: a newer MCPack wrote a batch this version can't read (21A, §4);
 * - `OWN_WRITER`: a batch, or a `writer` record, under this copy's writer number that it didn't write (T-J3);
 * - `SETTING_CHANGED`: the journal's hash setting changed under this copy;
 * - `JOURNAL_UNREADABLE`: reading the journal failed (an I/O error), so what other copies wrote is unknown.
 *
 * @since v2.0 (Phase 19)
 */
export type CatchUpFailureCode = 'JOURNAL_DAMAGED' | 'JOURNAL_SHRANK' | 'JOURNAL_NEWER_FORMAT' | 'OWN_WRITER' | 'SETTING_CHANGED' | 'JOURNAL_UNREADABLE';

/**
 * The operator line when catch-up stops this copy (19-08) **[DOCUMENTED]**:
 * which copy (its writer number in the journal) detected what.
 *
 * @since v2.0 (Phase 19)
 */
export function catchUpFailedLine(writer: number | null, detail: string): string {
  return (
    `MCPack: this copy (writer ${writer ?? 'unknown'}, pid ${process.pid}) stopped writing the journal and refuses gated calls ` +
    `until it restarts: ${detail.replace(/^MCPack: /, '')}`
  );
}

const FAILED_STEPS: Readonly<Record<JournalFailure['op'], string>> = Object.freeze({
  write: 'a write to the journal',
  fsync: "the journal's flush",
  fsyncDir: "the flush of the journal's folder",
  ftruncate: "cutting off the journal's torn end",
});

/**
 * The operator line when a write or a flush failed and stopped this copy (Phase 22; ADR-001 §4.4) **[DOCUMENTED]**: what
 * failed and why, and that this is the copy to stop. Whoever asked for the flush: a call, the drain, a view, a webhook.
 *
 * @since v2.0 (Phase 22)
 */
export function journalFailedLine(writer: number | null, failure: JournalFailure): string {
  return (
    `MCPack: ${FAILED_STEPS[failure.op]} failed (${failure.message}). This copy (writer ${writer ?? 'unknown'}, pid ${process.pid}) stopped writing ` +
    'and keeps the write lock: every copy on this journal refuses gated calls until this one is stopped.'
  );
}

/** A catch-up failure as the failed state's error (catch-up.ts errors keep their code). */
function catchUpFailure(error: unknown): JournalFailedError {
  if (error instanceof JournalFailedError) return error;
  const code = (error as { code?: unknown } | null)?.code;
  const known: CatchUpFailureCode = code === 'JOURNAL_DAMAGED' || code === 'JOURNAL_SHRANK' || code === 'JOURNAL_NEWER_FORMAT' ? code : 'JOURNAL_UNREADABLE';
  const detail = error instanceof Error ? error.message : String(error);
  const message = known === 'JOURNAL_UNREADABLE' ? `reading the journal failed (${detail}).` : detail;
  // `write`: the copy can't write behind what it read (JournalFailure names no catch-up step).
  const failure: JournalFailure = { op: 'write', code: known, message };
  return new JournalFailedError(failure, { cause: error });
}

function failedWith(code: CatchUpFailureCode, message: string): JournalFailedError {
  return new JournalFailedError({ op: 'write', code, message });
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

/**
 * Whether a caller record's `meta` is over `PERSISTED_LIMITS.metaEvidenceBytes` of JSON (21A-23; Phase 21 contracts
 * draft 3.5): its builder caps every part, so at most 3,911 bytes; a larger one is a writer bug, refused at commit.
 */
function metaTooLarge(record: Readonly<Record<string, unknown>>): boolean {
  const meta = record['meta'];
  return meta !== undefined && Buffer.byteLength(JSON.stringify(meta), 'utf8') > PERSISTED_LIMITS.metaEvidenceBytes;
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

/**
 * Whether deleting `key`, whose value was `prior`, leaves deleted sealed data
 * in the journal's bytes (the hourly compaction trigger, D-19-27): a sealed
 * request or result, or an operation record that kept a sealed result. An
 * operation record without one, the usual case, doesn't (19-15).
 */
function deletesSealedData(key: string, prior: unknown): boolean {
  if (!SEALED_PREFIXES.some((p) => key.startsWith(p))) return false;
  if (!key.startsWith('op/')) return true;
  return isObject(prior) && prior['result'] != null;
}

const utf8 = new TextDecoder('utf-8');

const RECORD_KINDS: ReadonlySet<unknown> = new Set(['state', 'evidence', 'event', 'writer']);

/**
 * The trusted read of a durable frame (19-08, for 19-09's drain): this
 * journal's own frames, which this process wrote or validated as recovery
 * does when it read them, under a batch checksum checked again on every
 * read. So no duplicate-key scan, canonical re-serialisation or shape check,
 * the bulk of `decodeRecord`'s cost: the JSON and its envelope only.
 */
function trustedRecord(frame: Uint8Array): JournalRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8.decode(frame));
  } catch {
    return undefined;
  }
  if (!isObject(parsed) || parsed['v'] !== 0 || !RECORD_KINDS.has(parsed['kind'])) return undefined;
  if (parsed['kind'] === 'evidence' && !isObject(parsed['record'])) return undefined;
  return parsed as unknown as JournalRecord;
}

/** The key a durable record keeps in the view or the indexes, or undefined (writer records, journal-written gate records). */
function keyOfRecord(record: JournalRecord): string | undefined {
  if (record.kind === 'state') return record.key;
  if (record.kind === 'evidence') {
    return JOURNAL_PHASES.has(record.record.phase) ? undefined : evidenceKey(record.record as unknown as EvidenceRecord);
  }
  if (record.kind === 'event') return `${OUTBOX_PREFIX}${String((record.event as unknown as Record<string, unknown>)['eventId'])}`;
  return undefined;
}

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
  /** Enqueue order, across this copy's queued batches. */
  readonly order: number;
  /** Its `expect` entries, checked again when another copy's batch touches one of their keys (19-08). */
  readonly expect: readonly (readonly [string, number])[];
  /** The writer's entry, once queued. */
  entry: WriterEntry | undefined;
  readonly slots: Slot[];
  readonly specials: string[];
  readonly durable: boolean;
  readonly queuedAt: number;
  readonly onLate: (() => void) | undefined;
  readonly onLost: ((conflict: string) => void) | undefined;
  /** Settled for the caller: written, failed or timed out. */
  settled: boolean;
  timedOut: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  resolve(result: CommitResult): void;
  reject(error: unknown): void;
  /** Told how it ended, once: written (no failure), or not. Those who wait for what it wrote ({@link StateStore}). */
  readonly ended: ((failure?: EntryFailure) => void)[];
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

/** An `onDisk` read whose record couldn't be flushed within the durable wait. */
const NOT_ON_DISK = "MCPack: the journal's disk didn't answer in time, so what it holds can't be shown yet; try again.";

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
  const stat = options.stat ?? nodeJournalStat;
  const ownsWriteLock = options.writeLock === undefined;
  // Made at open (I-worker starts its thread then), and dropped again by a refused open, so a later open makes its own:
  // the dropped worker's exit hands the lock file back before `close` resolves (21A-fix1), never two workers at once.
  let ownLock: WriteLock | undefined;
  const lockOf = (): WriteLock => options.writeLock ?? (ownLock ??= createWriteLock({ locks, dir: options.dir, timer }));
  const log = options.log ?? ((line: string) => console.error(line));
  /** The setting this copy writes under (19-15): the journal's while a startup switch is pending. */
  let activeSetting: HashSetting = setting;
  let switchPending = false;
  const sizes = createRecordSizes({ log });

  // ─── The current file (19-15: compaction) ───
  /** The first batch's time and seq of the current file; null while it has none. */
  let fileStartedAt: number | null = null;
  let fileFirstSeq: number | null = null;
  /** The first deletion of sealed data in the current file (gate time), or null. */
  let sealedDeletedAt: number | null = null;
  /** The current file's snapshot ends here (0: not a snapshot); records after it count for the daily trigger. */
  let snapshotThrough = 0;
  let recordsSinceSnapshot = 0;
  /** The highest writer and generation, `writer` records and a snapshot's restatement alike. */
  const writers = new WritersTally();
  /** The current file's records up to its snapshot's end, collected while opening when the checkpoint store's latest predates it. */
  let collecting: { records: JournalRecord[]; through: number | null } | null = null;
  const alarmGaps: { fromSeq: number; throughSeq: number }[] = [];
  /** The kept file read for the drain (`readAfter` below the current file): its descriptor, inode and batches. */
  let keptReader: { fd: number; ino: number; batches: BatchLocation[]; lastSeq: number } | null = null;
  const compactions = { count: 0, lastAt: null as number | null };
  /** The current file's last seq known to be on disk, whether the file's name is, and the last seq each writer wrote in it. */
  let flushedSeq = 0;
  let nameFlushed = false;
  const lastBy = new Map<number, number>();

  let state: 'new' | 'opening' | 'open' | 'closed' = 'new';
  let writer: JournalWriter | undefined;
  let fd: number | undefined;
  /** The journal file as this copy follows it (19-08), shared with the writer once open. */
  let cursor: JournalCursor | undefined;
  let writerNumber: number | null = null;
  let headSeq = 0;
  let nextToken = 0;
  let nextOrder = 0;
  let supersededBy: number | null = null;
  /** Live queued batches, in enqueue order (19-08: checked again after catch-up). */
  const live = new Set<QueuedBatch>();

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
    exclusive: { holds: 0, maxHoldMs: 0, maxLockWaitMs: 0 },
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

  /** Reads one batch's frames from disk, its checksums checked again; or what doesn't decode. */
  const framesAt = async (from: number, offset: number): Promise<readonly Uint8Array[] | 'header' | 'payload'> => {
    const head = new Uint8Array(HEADER_BYTES);
    await fileOps.readAt(from, head, offset);
    const decoded = decodeHeader(head);
    if (!decoded.ok) return 'header';
    const payload = new Uint8Array(decoded.header.payloadBytes);
    await fileOps.readAt(from, payload, offset + HEADER_BYTES);
    const frames = decodePayload(decoded.header, payload);
    return frames.ok ? frames.frames : 'payload';
  };

  /** One batch's frames from the journal. */
  const readFrames = async (offset: number): Promise<readonly Uint8Array[]> => {
    const frames = await framesAt(cursor!.fd, offset);
    if (frames === 'header') throw new Error(`MCPack: internal: no batch header at byte ${offset} of the journal.`);
    if (frames === 'payload') throw new Error(`MCPack: internal: the batch at byte ${offset} of the journal doesn't decode.`);
    return frames;
  };

  const readRecord = async (offset: number, index: number): Promise<JournalRecord> => {
    const record = trustedRecord((await readFrames(offset))[index]!);
    if (record === undefined) throw new Error(`MCPack: internal: record ${index} of the batch at byte ${offset} doesn't decode.`);
    return record;
  };

  /** A durable evidence record, as committed. */
  const readEvidence = async (key: string): Promise<Versioned<unknown> | undefined> => {
    const at = evidence.get(key);
    if (at === undefined) return undefined;
    const record = (await readRecord(at.batchOffset, at.index)) as Extract<JournalRecord, { kind: 'evidence' }>;
    return deepFreeze({ version: at.seq, value: asCommittedEvidence(record.record as unknown as Record<string, unknown>) });
  };

  const readState = (key: string, onDisk: boolean): Versioned<unknown> | undefined => {
    const writes = onDisk ? undefined : pending.get(key);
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

  /** State keys at one instant ({@link StateStore.getMany}): no `await` between them. */
  const readStates = (keys: readonly string[]): readonly KeyRead[] =>
    keys.map((key) => {
      const entry = readState(key, false);
      return Object.freeze({ version: entry?.version ?? 0, value: entry?.value, queued: pending.has(key) });
    });

  const read = async (key: string, onDisk = false): Promise<Versioned<unknown> | undefined> => {
    if (key.startsWith(EVIDENCE_PREFIX)) return readEvidence(key);
    if (key.startsWith(OUTBOX_PREFIX)) return readOutbox(key);
    const entry = readState(key, onDisk);
    // The entry as it was read: a change since then is a later one, and doesn't undo it.
    if (onDisk && entry !== undefined && !(await untilOnDisk(entry.version))) throw new Error(NOT_ON_DISK);
    return entry;
  };

  // ─── Applying records (recovery and durable batches) ──────────────────────

  /** What a record means for the current file's compaction status and the writers (19-15). */
  const noteRecord = (record: JournalRecord, seq: number, time: number, prior: unknown): void => {
    if (seq > snapshotThrough) recordsSinceSnapshot += 1;
    if (collecting !== null && (collecting.through === null || seq <= collecting.through)) collecting.records.push(record);
    if (record.kind === 'state') {
      if (record.value === null && deletesSealedData(record.key, prior)) sealedDeletedAt ??= time;
      if (record.key === WRITERS_KEY) {
        const restated = readWritersRecord(record.value);
        if (restated !== undefined) writers.restated(restated);
      } else if (record.key === COMPACTION_KEY) {
        const compaction = readCompactionRecord(record.value);
        // The snapshot's own record, the file's first: a settle writes it again, behind a truncation accepted inside the snapshot too.
        if (compaction !== undefined && snapshotThrough === 0 && seq <= compaction.throughSeq) {
          snapshotThrough = compaction.throughSeq;
          recordsSinceSnapshot = 0;
          if (collecting !== null) collecting.through = compaction.throughSeq;
        }
      }
    } else if (record.kind === 'writer') {
      writers.writer(record as WriterRecord);
    } else if (record.kind === 'evidence' && record.record.phase === 'alarm_gap') {
      const stretch = (record.record as unknown as { unverifiable?: { fromSeq: number; throughSeq: number } }).unverifiable;
      if (stretch !== undefined) alarmGaps.push({ fromSeq: stretch.fromSeq, throughSeq: stretch.throughSeq });
    } else if (record.kind === 'evidence' && record.record.phase === 'gap' && seq <= snapshotThrough) {
      // A truncation accepted inside the snapshot (the only gap the chain lets in there): it ends here, not where it said.
      snapshotThrough = seq - 1;
      recordsSinceSnapshot = 1;
    }
  };

  const applyRecorded = (record: JournalRecord, batchOffset: number, index: number, time: number): void => {
    const seq = seqOf(record);
    const prior = record.kind === 'state' ? view.get(record.key)?.value : undefined;
    if (record.kind === 'state') {
      if (record.value === null) view.delete(record.key);
      else view.set(record.key, { version: seq, alias: undefined, value: record.value });
    } else if (record.kind === 'evidence') {
      if (!JOURNAL_PHASES.has(record.record.phase)) evidence.set(evidenceKey(record.record as unknown as EvidenceRecord), { seq, batchOffset, index });
    } else if (record.kind === 'event') {
      const event = record.event as unknown as Record<string, unknown>;
      outbox.set(`${OUTBOX_PREFIX}${String(event['eventId'])}`, { version: seq, value: { ...event, seq: 0 } });
    }
    noteRecord(record, seq, time, prior);
    headSeq = seq;
  };

  /** The snapshot the current file starts with, in bytes: where the first batch after it starts (item 5's size trigger). */
  const snapshotBytes = (): number => {
    if (snapshotThrough === 0) return 0;
    let lo = 0;
    let hi = batches.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (batches[mid]!.firstSeq > snapshotThrough) hi = mid;
      else lo = mid + 1;
    }
    return lo < batches.length ? batches[lo]!.offset : (writer?.offset ?? 0);
  };

  const noteBatch = (offset: number, firstSeq: number, count: number, time: number, writer: number): void => {
    const last = batches[batches.length - 1];
    if (last !== undefined && last.offset === offset) last.count = Math.max(last.count, count);
    else {
      batches.push({ offset, firstSeq, count });
      flushedSeq = Math.max(flushedSeq, lastBy.get(writer) ?? 0);
      lastBy.set(writer, firstSeq + count - 1);
    }
    if (fileStartedAt === null) {
      fileStartedAt = time;
      fileFirstSeq = firstSeq;
    }
    writers.header(writer);
  };

  // ─── Committing ───────────────────────────────────────────────────────────

  const removePending = (batch: QueuedBatch): void => {
    live.delete(batch);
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
    let resetTo: number | undefined;
    for (let i = 0; i < records.length; i += 1) {
      const record = records[i]!;
      const slot = batch.slots[i]!;
      const seq = seqOf(record);
      const prior = slot.kind === 'state' ? view.get(slot.key)?.value : undefined;
      if (slot.kind === 'state') {
        if (slot.write.value === null) view.delete(slot.key);
        else view.set(slot.key, { version: seq, alias: slot.write.token, value: slot.write.value });
      } else if (slot.kind === 'evidence') {
        const phase = String((slot.value as Record<string, unknown>)['phase']);
        if (!JOURNAL_PHASES.has(phase)) evidence.set(slot.key, { seq, batchOffset: at.batchOffset, index: at.firstIndex + i });
        if (phase === 'clock') resetTo = resetWallOf([slot.value]) ?? resetTo;
      } else {
        outbox.set(slot.key, { version: seq, value: slot.value });
      }
      noteRecord(record, seq, at.time, prior);
    }
    // A clock reset this copy wrote (19-14): from this batch on the gate's time is the system clock again. The
    // writer calls done before it stamps its next batch, so no later batch of this copy carries the old mark.
    if (resetTo !== undefined) clock.reset(resetTo);
    const last = seqOf(records[records.length - 1]!);
    headSeq = last;
    noteBatch(at.batchOffset, seqOf(records[0]!) - at.firstIndex, at.firstIndex + records.length, at.time, writerNumber!);
    // Its commit was answered before this: its durable wait timed out, or it is `durable: false`.
    if (batch.timedOut || !batch.durable) batch.onLate?.();
    for (const tell of batch.ended) tell();
    if (batch.settled) return;
    batch.settled = true;
    if (batch.durable) metrics.durableWait.add(timer() - batch.queuedAt);
    batch.resolve(Object.freeze({ ok: true, seq: last }));
  };

  const fail = (batch: QueuedBatch, failure: EntryFailure): void => {
    clearTimeout(batch.timer);
    removePending(batch);
    if (failure.kind === 'conflict') {
      if (failure.crossCopy === true) metrics.conflicts.crossCopy += 1;
      else countConflict(failure.conflict);
    }
    if (batch.timedOut || !batch.durable) batch.onLost?.(failure.kind === 'conflict' ? failure.conflict : 'journal_failed');
    for (const tell of batch.ended) tell(failure);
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

  /**
   * A batch that puts nothing ({@link StateStore}): on disk once this copy's queued batches that wrote what it expects
   * are. `expect` holds in the copy's view, so each is the last one queued on its key; the ones before it land first or
   * fail it with them (the cascade). What isn't queued may be of another copy that hasn't flushed it: up to the last of
   * those, or up to all that was read when a key isn't there, for what deleted it left no version.
   */
  const expectedOnDisk = (expect: CommitBatch['expect']): TwoPhaseCommit => {
    const waitsFor = new Map<QueuedBatch, string>();
    let through = 0;
    for (const key of Object.keys(expect ?? {})) {
      const queued = pending.get(key)?.at(-1)?.batch ?? pendingSpecial.get(key)?.batch;
      if (queued !== undefined) waitsFor.set(queued, key);
      else through = Math.max(through, view.get(key)?.version ?? evidence.get(key)?.seq ?? outbox.get(key)?.version ?? headSeq);
    }
    // This copy's own flush covers what other copies wrote before it.
    if (waitsFor.size === 0) {
      if (through <= onDiskSeq()) return settledBoth(OK);
      const flushed = untilOnDisk(through).then((is) => (is ? OK : conflict('durable_timeout')));
      flushed.catch(() => undefined);
      return { queued: Promise.resolve(OK), durable: flushed };
    }
    const durable = new Promise<CommitResult>((resolve, reject) => {
      const timeout = setTimeout(() => resolve(conflict('durable_timeout')), timeoutMs);
      timeout.unref();
      for (const [queued, key] of waitsFor) {
        queued.ended.push((failure) => {
          waitsFor.delete(queued);
          if (failure === undefined && waitsFor.size > 0) return;
          clearTimeout(timeout);
          if (failure === undefined) resolve(OK);
          else if (failure.kind === 'conflict') resolve(conflict(`version:${key}`));
          else reject(failure.error);
        });
      }
    });
    durable.catch(() => undefined);
    return { queued: Promise.resolve(OK), durable };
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
    if (ordered.length === 0) return expectedOnDisk(batch.expect);
    if (ordered.length > MAX_RECORDS) return settledBoth(conflict('batch_too_large'));
    const prepared: PreparedRecord[] = [];
    let payload = 0;
    let decides = false;
    const zero = zeroDigest(activeSetting.alg);
    try {
      for (const item of ordered) {
        let unchained: UnchainedRecord;
        if (item.kind === 'state') {
          unchained = { kind: 'state', key: item.key, value: item.value };
        } else if (item.kind === 'evidence') {
          // A copy's start is this store's to say (startRecordsNow), never a caller's.
          if (item.value['phase'] === 'start') return settledBoth(conflict('record_invalid'));
          // Indexed by its own decision ID and phase, so the key survives a restart.
          if (item.key !== evidenceKey(item.value as unknown as EvidenceRecord)) return settledBoth(conflict('record_invalid'));
          const probe = { v: 0, kind: 'evidence', record: { ...item.value, seq: 1, prev: zero, evidenceSeq: 1, evidencePrev: zero, hash: zero } };
          // A malformed gate tag, `meta`'s included, or a `meta` past its limit is a writer bug (21A-23; draft 3.5).
          if (!checkRecordShape(probe, 'writer').ok || evidenceTagMismatch(item.value, activeSetting) !== null || metaTooLarge(item.value)) {
            return settledBoth(conflict('record_invalid'));
          }
          if (DECIDING_PHASES.has(String(item.value['phase']))) decides = true;
          unchained = { kind: 'evidence', record: item.value as unknown as EvidenceBody };
        } else {
          if (item.key !== `${OUTBOX_PREFIX}${String(item.value['eventId'])}`) return settledBoth(conflict('record_invalid'));
          unchained = { kind: 'event', event: item.value };
        }
        // Lone surrogates make canonical JSON throw (RFC 8785 §3.2.2.2): record_invalid.
        prepared.push(prepareRecord(unchained, activeSetting.alg));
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
      order: (nextOrder += 1),
      expect: Object.entries(batch.expect ?? {}),
      entry: undefined,
      slots: [],
      specials: [],
      durable: opts.durable !== false,
      queuedAt: timer(),
      onLate: opts.onLate,
      onLost: opts.onLost,
      settled: false,
      timedOut: false,
      timer: undefined,
      resolve,
      reject,
      ended: [],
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
      if (item.value !== null) sizes.add(item.bytes);
    }
    if (queued.durable && opts.untimed !== true) {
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
      fenced: isFencedBatch(batch),
      notAfter: batch.notAfter,
      bytes: payload,
      done: (records, at) => done(queued, records, at),
      fail: (failure) => fail(queued, failure),
    };
    queued.entry = entry;
    live.add(queued);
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

  // ─── Catch-up (19-08) ─────────────────────────────────────────────────────

  /** Whether `q`'s `expect` on `key` still holds: against the last write queued before it, else the durable view. */
  const expectHolds = (q: QueuedBatch, key: string, expected: number): boolean => {
    if (key.startsWith(EVIDENCE_PREFIX) || key.startsWith(OUTBOX_PREFIX)) {
      const queued = pendingSpecial.get(key);
      const current =
        queued !== undefined && queued.batch.order < q.order ? queued.token : (evidence.get(key)?.seq ?? outbox.get(key)?.version ?? 0);
      return expected === current;
    }
    const writes = pending.get(key);
    if (writes !== undefined) {
      for (let i = writes.length - 1; i >= 0; i -= 1) {
        const write = writes[i]!;
        if (write.batch.order < q.order) return expected === (write.value === null ? 0 : write.token);
      }
    }
    const entry = view.get(key);
    if (entry === undefined) return expected === 0;
    return expected === entry.version || (entry.alias !== undefined && expected === entry.alias);
  };

  /**
   * Another copy's batches touched `touched` (every key, after a replaced
   * file): the queued batches whose `expect` they made stale fail, with the
   * later ones that share a key with them (D-19-09; the writer's cascade).
   */
  const revalidate = (touched: ReadonlySet<string> | 'all'): void => {
    if (touched !== 'all' && touched.size === 0) return;
    const stale = new Map<WriterEntry, string>();
    for (const q of live) {
      for (const [key, expected] of q.expect) {
        if (touched !== 'all' && !touched.has(key)) continue;
        if (!expectHolds(q, key, expected)) {
          stale.set(q.entry!, key);
          break;
        }
      }
    }
    if (stale.size > 0) writer!.crossCopy(stale);
  };

  /** Keys other copies' batches wrote during the catch-up in progress; `'all'` after a replaced file. */
  let touched: Set<string> | 'all' | null = null;
  /**
   * The head this copy knew when the catch-up in progress started. Only
   * batches after it are new to this copy: a replaced file's rebuild reads
   * this copy's own earlier batches again, which are neither foreign (T-J3)
   * nor new to the analytics view.
   */
  let knownHead = 0;
  /** When catch-up last applied a batch another copy wrote, on the gate clock (the fairness yield's second signal). */
  let othersAt = Number.NEGATIVE_INFINITY;
  /**
   * The quarantine folder's modification time when this copy last looked
   * under the lock (19-08: a gap record a crash lost). Null: no folder.
   */
  let quarantineSeen: number | null = null;
  const quarantineMtime = (): number | null => {
    try {
      return statSync(join(options.dir, 'quarantine')).mtimeMs;
    } catch {
      return null;
    }
  };

  /** A `writer` record another copy wrote: a higher generation is reported once; this copy's own number is refused (T-J3). */
  const noteWriterRecord = (record: WriterRecord): void => {
    if (record.writer === writerNumber) {
      throw failedWith('OWN_WRITER', `a writer record names writer ${record.writer}, this copy's number, and this copy didn't write it.`);
    }
    const mine = identity.generation;
    if (mine === null || record.generation === null || record.generation <= mine) return;
    if (supersededBy !== null && record.generation <= supersededBy) return;
    supersededBy = record.generation;
    options.onSuperseded?.(record.generation);
  };

  /**
   * After every catch-up (21A-04; draft 1.7 part 1): the highest generation the tally names against this copy's. A
   * compaction's `mcpack/writers` record raises it without any `writer` record in the file, so this is what
   * supersedes a copy that was paused across one. Once per generation, as {@link noteWriterRecord}.
   */
  const noteTally = (): void => {
    const mine = identity.generation;
    const highest = writers.generation;
    if (mine === null || highest === null || highest <= mine) return;
    if (supersededBy !== null && highest <= supersededBy) return;
    supersededBy = highest;
    options.onSuperseded?.(highest);
  };

  /** One batch another copy wrote, validated by catch-up: into the view and the indexes, as recovery applies them. */
  const applyOthers = (batch: RecoveredBatch): void => {
    const unseen = batch.header.firstSeq > knownHead;
    if (unseen && batch.header.writer === writerNumber) {
      throw failedWith(
        'OWN_WRITER',
        `the batch at byte ${batch.offset} (seq ${batch.header.firstSeq}) carries this copy's writer number ${batch.header.writer}, ` +
          "and this copy didn't write it: another process writes in its name.",
      );
    }
    // D-19-18: every header time another copy wrote raises the gate's high-water mark; a clock reset record
    // (19-14) then lowers it to the reset's time, as on the copy that wrote it.
    clock.observe(batch.header.time);
    const resetTo = clockResetIn(batch.records);
    if (resetTo !== undefined) clock.reset(resetTo);
    noteBatch(batch.offset, batch.header.firstSeq, batch.header.count, batch.header.time, batch.header.writer);
    if (unseen) othersAt = clock.now();
    batch.records.forEach((record, index) => {
      if (index === 0) checkReplacedStart(record);
      if (unseen && record.kind === 'writer') noteWriterRecord(record as WriterRecord);
      applyRecorded(record, batch.offset, index, batch.header.time);
      const key = keyOfRecord(record);
      if (key !== undefined && touched instanceof Set) touched.add(key);
    });
    if (!unseen) return;
    try {
      options.onCaughtUp?.(batch.records);
    } catch {
      // Analytics never stops the journal.
    }
  };

  /**
   * The journal files this copy has followed, and whether it is moving to another one now (a compaction, a reload):
   * `batches` and the descriptor are then not of one file, and {@link readAfter} waits. Once a catch-up ends they are,
   * also when the new file stopped this copy ({@link stopped}): the cursor is where the view is (`catch-up.ts`).
   */
  let files = 0;
  let movingFile = false;
  /** The head this copy had read when compaction replaced the file (19-15): the new file must continue it. */
  let replacedFrom: { readonly seq: number; readonly hash: string | null } | null = null;

  /** Compaction replaced the file (19-15): the view is rebuilt from the new file's start; every queued `expect` is checked again. */
  const replaced = (): void => {
    replacedFrom = { seq: cursor!.chain.headSeq, hash: cursor!.chain.head };
    files += 1;
    movingFile = true;
    view.clear();
    evidence.clear();
    outbox.clear();
    batches.length = 0;
    headSeq = 0;
    touched = 'all';
    fileStartedAt = null;
    fileFirstSeq = null;
    sealedDeletedAt = null;
    snapshotThrough = 0;
    recordsSinceSnapshot = 0;
    flushedSeq = 0;
    nameFlushed = false;
    lastBy.clear();
    closeKeptReader();
  };

  /**
   * The first record of a replaced file (19-15; ADR-001 §4.7 item 9): a
   * snapshot continues the numbering, so it never starts at or before what
   * this copy had read, and right after it, it links to that head. A file
   * starting at seq 1 (a copy of the whole journal) is verified from there.
   */
  const checkReplacedStart = (record: JournalRecord): void => {
    const from = replacedFrom;
    if (from === null) return;
    replacedFrom = null;
    const seq = seqOf(record);
    const prev = record.kind === 'evidence' ? record.record.prev : record.prev;
    // A whole file from seq 1 is verified from its start; a snapshot must continue what this copy read.
    if (seq !== 1 && (seq <= from.seq || (seq === from.seq + 1 && prev !== from.hash))) {
      throw failedWith(
        'JOURNAL_DAMAGED',
        `the journal was replaced by a file starting at seq ${seq} that doesn't continue the seq ${from.seq} this copy had read.`,
      );
    }
  };

  /** While opening: the journal's first record is a snapshot's restatement and the checkpoint store's latest predates it. */
  const startCollecting = (record: JournalRecord): void => {
    const latest = options.startupCheck?.latest;
    if (latest === undefined || latest === null || record.kind !== 'evidence' || record.record.phase !== 'checkpoint') return;
    if (latest.seq < record.record.seq) collecting = { records: [], through: null };
  };

  /** The `fsync`s running outside the writer, each with its descriptor. */
  const flushing = new Set<{ readonly fd: number; readonly ended: Promise<unknown> }>();
  /** Closes a journal descriptor once no {@link flushFollowed} runs on it, without waiting for that: a closed one's number may name another file. */
  const closeJournalFd = (journalFd: number): Promise<void> => {
    const busy = [...flushing].filter((f) => f.fd === journalFd).map((f) => f.ended);
    if (busy.length === 0) return fileOps.close(journalFd);
    void Promise.all(busy).then(() => fileOps.close(journalFd)).catch(() => undefined);
    return Promise.resolve();
  };
  /** What catch-up works through: it closes the descriptor of a file that was replaced. */
  const catchUpOps: FileOps = Object.create(fileOps, { close: { value: closeJournalFd } }) as FileOps;

  /**
   * `fsync` the file this copy follows through `journalFd`, one of the cursor's two: a descriptor opened after another
   * copy's `fsync` failed wouldn't say so. Never two at once on one descriptor, for the same reason.
   */
  const flushFollowed = async (journalFd: number): Promise<void> => {
    const [file, through] = [files, headSeq];
    const run = (async () => {
      if (!nameFlushed) await fileOps.fsyncDir(options.dir);
      await fileOps.fsync(journalFd);
    })();
    const entry = { fd: journalFd, ended: run.catch(() => undefined) };
    flushing.add(entry);
    try {
      await run;
    } catch (error: unknown) {
      writer!.failFrom(error);
      throw error;
    } finally {
      flushing.delete(entry);
    }
    if (file !== files) return;
    nameFlushed = true;
    flushedSeq = Math.max(flushedSeq, through);
  };

  /** {@link FileStateStore.flushRead}'s flushes, one after the other. */
  let lastFlushRead: Promise<unknown> = Promise.resolve();
  const flushRead = async (): Promise<void> => {
    await oneFile();
    const { fd: readFd, flushFd } = cursor!;
    if (flushFd === undefined) return;
    // Of any other file it would say nothing about this one.
    const [read, flushed] = [fstatSync(readFd, { bigint: true }), fstatSync(flushFd, { bigint: true })];
    if (read.dev === flushed.dev && read.ino === flushed.ino) await flushFollowed(flushFd);
  };

  const catchUpOptions = (): CatchUpOptions => ({
    path,
    fileOps: catchUpOps,
    stat,
    now: options.wallNow ?? Date.now,
    onBatch: applyOthers,
    onReplaced: replaced,
    chainOptions: JOURNAL_CHAIN_OPTIONS,
  });

  const onDiskSeq = (): number => Math.max((fileFirstSeq ?? 1) - 1, nameFlushed ? flushedSeq : 0);

  /** A {@link flushRead} in its turn, unless `known` by then: one before it covered what this one is for. */
  const flushReadInTurn = (known: () => boolean = () => false): Promise<void> => {
    const run = lastFlushRead.then(() => (known() ? undefined : flushRead()));
    lastFlushRead = run.catch(() => undefined);
    return run;
  };

  /** {@link FileStateStore.untilOnDisk}. */
  const untilOnDisk = async (seq: number): Promise<boolean> => {
    const known = (): boolean => seq <= onDiskSeq();
    if (known()) return true;
    let waiting = true;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<false>((resolve) => {
      timeout = setTimeout(() => resolve(false), timeoutMs);
      timeout.unref();
    });
    const flushed = (async (): Promise<true> => {
      for (await flushReadInTurn(known); waiting && !known(); await flushReadInTurn(known)) {
        // The file was replaced under the flush, which then said nothing.
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return true;
    })();
    flushed.catch(() => undefined);
    try {
      return await Promise.race([flushed, late]);
    } finally {
      waiting = false;
      clearTimeout(timeout);
    }
  };

  /** After a catch-up: the hash setting must be the one this copy writes under (a switch is 19-15's, at startup), then the stale queued batches fail. */
  const settle = (): void => {
    const keys = touched;
    touched = null;
    movingFile = false;
    const now = cursor!.chain.setting;
    if (now !== null && !sameSetting(now, activeSetting)) {
      throw failedWith('SETTING_CHANGED', `the journal's hash setting changed under this copy to ${now.alg} with "${now.contentKeyId}" and "${now.principalKeyId}".`);
    }
    if (keys !== null) revalidate(keys);
    noteTally();
  };

  /** The catch-up failure that stopped this copy. Its view may end partway through a file, inside the snapshot too. */
  let stop: JournalFailedError | null = null;
  let saidStopped = false;
  /**
   * Why this copy stopped, logged once for the operator: the write or flush that failed, whoever met it first, or what a
   * catch-up `found`. A failed write while the copy opens or closes isn't: the start is refused with it, or the lock goes.
   */
  const sayStopped = (found?: JournalFailure): void => {
    const line = fileOps.failure !== null && state === 'open' ? journalFailedLine(writerNumber, fileOps.failure) : found && catchUpFailedLine(writerNumber, found.message);
    if (saidStopped || line === undefined) return;
    saidStopped = true;
    log(line);
  };
  /** A catch-up failure as the failed state's error. */
  const stopped = (error: unknown): JournalFailedError => {
    const failure = catchUpFailure(error);
    movingFile = false;
    stop ??= failure;
    sayStopped(failure.failure);
    return failure;
  };

  // One catch-up at a time, fresh or under the lock: each reads from where the last one stopped.
  let catching: Promise<unknown> = Promise.resolve();
  let catchUps = 0;
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    catchUps += 1;
    const next = catching.then(run, run).finally(() => {
      catchUps -= 1;
    });
    catching = next.catch(() => undefined);
    return next;
  };

  /** The writer's catch-up under the write lock; resolves with a repaired tail's `gap` record to write first. */
  let lockedCatchUp: Promise<unknown> | null = null;
  const beforeWrite = (): Promise<readonly PreparedRecord[]> => {
    const run = serial(async (): Promise<readonly PreparedRecord[]> => {
      // A fresh read stopped this copy while this catch-up waited its turn: nothing is read, repaired or written after it.
      if (writer!.failure !== null) throw writer!.failure.error;
      touched = new Set();
      knownHead = headSeq;
      let gap: GapInput | null;
      try {
        gap = (await catchUpLocked(cursor!, catchUpOptions())).gap;
        settle();
      } catch (error: unknown) {
        touched = null;
        throw stopped(error);
      }
      // Once for each file another copy put there: until its name is on disk, a power cut takes what is written into it.
      if (!nameFlushed) {
        await fileOps.fsyncDir(options.dir);
        nameFlushed = true;
      }
      // A gap record a crash lost (19-04's double fault, with several copies): a copy cut a dead writer's torn
      // tail into quarantine and died before writing its gap. The journal then ends right where the cut was,
      // and the next copy to write adds the gap. One stat a flush; the folder is listed only when it changed.
      const mtime = quarantineMtime();
      let looked = true;
      if (gap === null && mtime !== quarantineSeen && mtime !== null) {
        try {
          gap = await lostGap(cursor!.chain.headSeq);
        } catch {
          // An unreadable folder costs no write: look again at the next flush.
          looked = false;
        }
      }
      if (looked) quarantineSeen = mtime;
      if (gap === null) return [];
      const record = buildGateEvidence({ ts: clock.now(), decisionId: `gap_${randomId()}`, policyHash: options.policyHash, ...gap });
      return [prepareRecord({ kind: 'evidence', record }, activeSetting.alg)];
    });
    lockedCatchUp = run;
    const clear = (): void => {
      if (lockedCatchUp === run) lockedCatchUp = null;
    };
    void run.then(clear, clear);
    return run;
  };

  let freshQueued: Promise<void> | null = null;
  /**
   * A fresh catch-up (ADR-001 §4.7 item 2): every batch another copy made
   * durable before this call is applied when it resolves. Never rejects: a
   * journal it refuses puts the copy in the failed state.
   */
  const catchUp = (): Promise<void> => {
    if (state !== 'open' || writer!.failure !== null || writer!.writing) return Promise.resolve();
    if (lockedCatchUp !== null) return lockedCatchUp.then(() => undefined, () => undefined);
    if (catchUps === 0) {
      // The common case, one synchronous stat: nothing new since this copy last read or wrote.
      let now: ReturnType<JournalStat> | undefined;
      try {
        now = stat(path);
      } catch {
        now = undefined;
      }
      const c = cursor!;
      if (now !== undefined && now.dev === c.identity.dev && now.ino === c.identity.ino && now.size === c.offset) return Promise.resolve();
    }
    if (freshQueued !== null) return freshQueued;
    const run = serial(async (): Promise<void> => {
      freshQueued = null;
      if (state !== 'open' || writer!.failure !== null || writer!.writing) return;
      touched = new Set();
      knownHead = headSeq;
      try {
        await catchUpFresh(cursor!, catchUpOptions());
        settle();
      } catch (error: unknown) {
        touched = null;
        writer!.failFrom(stopped(error));
      }
    });
    freshQueued = run;
    return run;
  };

  // ─── Opening ──────────────────────────────────────────────────────────────

  const lockForStartup = async (): Promise<void> => {
    const limit = options.startupLockTimeoutMs ?? STARTUP_LOCK_TIMEOUT_MS;
    if (!(await lockOf().acquire({ timeoutMs: limit }))) throw new Error(startupLockRefusal(limit));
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

  /** A file's inode, or null when it doesn't exist. */
  const inodeOf = async (file: string): Promise<number | null> => {
    try {
      return (await fileOps.stat(file)).ino;
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return null;
      throw err;
    }
  };

  /** Removes a file and `fsync`s the directory; false when it didn't exist. */
  const removeDurably = async (file: string): Promise<boolean> => {
    try {
      await fileOps.unlink(file);
    } catch (err) {
      if (errorCode(err) === 'ENOENT') return false;
      throw err;
    }
    await fileOps.fsyncDir(options.dir);
    return true;
  };

  const keptPath = join(options.dir, KEPT_FILE);

  /** The journal's first record when it opens with a compaction snapshot, else null. */
  const openingRestatement = async (): Promise<OpeningRestatement | null> => {
    const first = await readRecord(batches[0]!.offset, 0);
    return first.kind === 'evidence' && first.record.seq > 1 ? (first.record as unknown as OpeningRestatement) : null;
  };

  /** The evidence the drain went past without sending it, as recorded with its position (`src/evidence/drain.ts`). */
  const skippedThrough = (): number => {
    const value = view.get('mcpack/sink')?.value;
    return sinkEvidenceSeq(isObject(value) ? value['skipped'] : undefined);
  };

  /** What is known of the kept file (`compaction.ts`), or null without one; under the write lock, after catching up. */
  const keptStanding = async (): Promise<KeptFileStanding | null> => {
    if ((await inodeOf(keptPath)) === null) return null;
    const hashAt = async (seq: number): Promise<string | null> => {
      const batch = batches.find((b) => b.firstSeq <= seq && seq < b.firstSeq + b.count);
      if (batch === undefined) return null;
      const record = await readRecord(batch.offset, seq - batch.firstSeq);
      return record.kind === 'evidence' ? record.record.hash : record.hash;
    };
    const record = readCompactionRecord(view.get(COMPACTION_KEY)?.value);
    return keptFileStanding({ path: keptPath, fileOps, opening: await openingRestatement(), record, skippedThrough: skippedThrough(), hashAt });
  };

  /**
   * Startup's look at the kept file: deleted when that is known to lose nothing (`compaction.ts`; a crash after its
   * record was cleared, a journal restored from it), else left, with one line. Resolves with the state records an
   * accepted truncation cut with the compaction record, for the startup batch.
   */
  const startupKept = async (): Promise<readonly UnchainedRecord[]> => {
    const standing = batches.length === 0 ? null : await keptStanding();
    if (standing === 'settled' || standing === 'in_journal') await removeDurably(keptPath);
    if (standing === 'unknown') log(KEPT_FILE_UNKNOWN_LINE);
    if (standing !== 'unrecorded') return [];
    const lost = await lostCompactionState({ path: keptPath, fileOps, opening: (await openingRestatement())! });
    log(KEPT_FILE_UNRECORDED_LINE);
    return lost.filter((record) => !view.has(record.key));
  };

  /** Frees the kept name for a compaction: what is there is deleted as startup does, else renamed, never lost (`compaction.ts`). */
  const freeKeptName = async (): Promise<void> => {
    const standing = await keptStanding();
    if (standing === null) return;
    if (standing === 'settled' || standing === 'in_journal') {
      await removeDurably(keptPath);
      return;
    }
    let ms = (options.wallNow ?? Date.now)();
    while ((await inodeOf(`${keptPath}-${ms}`)) !== null) ms += 1;
    await renameDurably(fileOps, keptPath, `${keptPath}-${ms}`);
    log(keptFileSetAsideLine(`${KEPT_FILE}-${ms}`));
  };

  /**
   * What says that this copy started, always in one batch: its `writer` record (§2.3; ADR-001 §4.7 item 10) and, in
   * proxy mode, the `start` evidence record under the same ID (21D), so neither is ever there without the other.
   */
  const startRecordsNow = (now: number): readonly UnchainedRecord[] => {
    const writerId = `wr_${randomId()}`;
    const writerRecord: UnchainedRecord = {
      kind: 'writer',
      ts: now,
      writer: writerNumber!,
      writerId,
      generation: identity.generation,
      fingerprint: identity.fingerprint,
      manifest: identity.manifest,
      mode: identity.mode,
      enforcement: identity.enforcement ?? { checked: identity.mode === 'enforce', failed: [] },
      mcpack: mcpackVersion(),
      node: process.version,
    };
    if (identity.start === undefined) return [writerRecord];
    const start: StartEvidence = { mode: identity.mode, generation: identity.generation, ...identity.start };
    return [{ kind: 'evidence', record: buildGateEvidence({ ts: now, phase: 'start', decisionId: writerId, policyHash: options.policyHash, start }) }, writerRecord];
  };

  /** The recovered state, for {@link FileStoreOptions.checkState}: under the write lock nothing is newer. */
  const recovered: Pick<StateStore, 'get' | 'scan'> = {
    get: async <T>(key: string) => view.get(key) as Versioned<T> | undefined,
    async *scan(prefix) {
      for (const [key, entry] of view) if (key.startsWith(prefix)) yield [key, entry] as const;
    },
  };

  const open = async (openOptions: { readonly switching?: boolean } = {}): Promise<RecoveryReport> => {
    if (state !== 'new') throw new Error('MCPack: internal: the journal store was already opened.');
    state = 'opening';
    let failedOpen = true;
    try {
      await lockForStartup();
      let bytes: number | null = null;
      try {
        bytes = (await fileOps.stat(path)).size;
      } catch (err) {
        if (errorCode(err) !== 'ENOENT') throw err;
      }
      // An empty journal beside a kept file was lost, not never written: refused before anything is changed.
      const keptThere = (await inodeOf(keptPath)) !== null;
      if ((bytes ?? 0) === 0 && keptThere) throw new Error(journalLostMessage(bytes === null));
      // One that can't be read refuses every start, before anything is changed: an I/O error decides nothing.
      if (keptThere) await lastKeptRecord(keptPath, fileOps);
      if (bytes === null) await fileOps.close(await createFileDurably(fileOps, path));
      // 19-15, under the write lock (no compaction runs): a snapshot a crash left unrenamed, and a kept name a crash
      // left on the journal itself (between compaction's link and its rename, ADR-001 §4.6 step 2).
      await removeDurably(join(options.dir, SNAPSHOT_TEMP_FILE));
      const keptIno = await inodeOf(keptPath);
      if (keptIno !== null && keptIno === (await inodeOf(path))) await removeDurably(keptPath);

      // Recovery: the view, the high-water mark, and the journal's writers and generations.
      const onBatch = (batch: RecoveredBatch): void => {
        // D-19-18: the high-water mark restored from every header time; a clock reset record lowers it (19-14).
        clock.observe(batch.header.time);
        const resetTo = clockResetIn(batch.records);
        if (resetTo !== undefined) clock.reset(resetTo);
        noteBatch(batch.offset, batch.header.firstSeq, batch.header.count, batch.header.time, batch.header.writer);
        batch.records.forEach((record, index) => {
          if (index === 0 && fileFirstSeq === batch.header.firstSeq) startCollecting(record);
          applyRecorded(record, batch.offset, index, batch.header.time);
          options.startupCheck?.observe(record);
        });
      };
      const result = await recover(path, fileOps, { onBatch, now: options.wallNow ?? Date.now, chainOptions: JOURNAL_CHAIN_OPTIONS });

      // ADR-001 §4.7 item 10: before this copy writes anything (T-M10's startup form). A snapshot restates the
      // highest generation and its fingerprint (`mcpack/writers`), so compaction never drops them (19-15).
      const mine = identity.generation;
      const maxGeneration = writers.generation;
      if (mine !== null && maxGeneration !== null) {
        if (mine < maxGeneration) throw new Error(lowerGenerationRefusal(mine, maxGeneration));
        if (mine === maxGeneration && writers.fingerprint !== identity.fingerprint) throw new Error(sameGenerationRefusal(mine));
      }
      // 19-15: a different hash setting is a switch, one-way only, and only with every other copy stopped.
      if (result.setting !== null && !sameSetting(result.setting, setting)) {
        const refusal = switchRefusal(result.setting, setting, retiredKeyIds(result.history, readRetiredRecord(view.get(RETIRED_KEY)?.value)));
        if (refusal !== null) throw new Error(refusal);
        if (openOptions.switching !== true) throw new SwitchNeededError(result.setting, setting);
        activeSetting = result.setting;
        switchPending = true;
      }
      const gap = result.gap ?? (result.status === 'clean' ? await lostGap(result.headSeq) : null);
      // 19-13: the checkpoint store's latest, compared before this copy writes (ADR-001 §4.5 step 2). 19-15: when it
      // predates the journal's first record (a snapshot), the kept file, a direct link or an alarm_gap verifies it.
      const latest = options.startupCheck?.latest;
      let beforeJournal = false;
      if (latest !== undefined && latest !== null && fileFirstSeq !== null && latest.seq < fileFirstSeq) {
        const records = collecting?.records ?? [];
        const first = records[0];
        if (first !== undefined && first.kind === 'evidence' && first.record.phase === 'checkpoint') {
          const compactionRecord = records.find((r) => r.kind === 'state' && r.key === COMPACTION_KEY);
          const snapshot: SnapshotOnDisk = {
            restatement: first.record as unknown as SnapshotOnDisk['restatement'],
            records,
            compaction: compactionRecord?.kind === 'state' ? readCompactionRecord(compactionRecord.value) : undefined,
            alarmGaps,
          };
          await checkBeforeJournal({ dir: options.dir, fileOps, latest, snapshot });
          beforeJournal = true;
        }
      }
      collecting = null;
      options.startupCheck?.verify({ status: result.status, headSeq: result.headSeq, evidenceSeq: result.evidenceSeq, ...(beforeJournal ? { beforeJournal } : {}) });
      await options.checkState?.(recovered, activeSetting);

      writerNumber = Math.max(result.maxWriter ?? 0, writers.maxWriter) + 1;
      if (writerNumber > MAX_WRITER) throw new Error('MCPack: the journal has run out of writer numbers; compact or restore it.');
      fd = await fileOps.open(path, 'r+');
      // Under the write lock nothing replaces the file, so the path's identity is the descriptor's.
      const id = stat(path);
      cursor = { fd, flushFd: await fileOps.open(path, 'r'), identity: { dev: id.dev, ino: id.ino }, offset: result.bytes, chain: result.chain };
      const lost = await startupKept();
      writer = new JournalWriter({
        fileOps,
        cursor,
        lock: lockOf(),
        writer: writerNumber,
        clock,
        idleFlushMs: options.idleFlushMs,
        timer,
        observer: {
          flushed(lockWaitMs, flushMs) {
            metrics.flushes += 1;
            metrics.lockWait.add(lockWaitMs);
            metrics.flush.add(flushMs);
          },
          exclusive(lockWaitMs, holdMs) {
            metrics.exclusive.holds += 1;
            metrics.exclusive.maxHoldMs = Math.max(metrics.exclusive.maxHoldMs, holdMs);
            metrics.exclusive.maxLockWaitMs = Math.max(metrics.exclusive.maxLockWaitMs, lockWaitMs);
          },
          ...(options.flushStamps === undefined ? {} : { stamped: options.flushStamps }),
        },
        beforeWrite,
        superseded: () => supersededBy !== null,
        othersActive: () => clock.now() - othersAt < OTHERS_ACTIVE_MS,
        beforeLock: () => catchUp(),
        onFlushed: () => (flushedSeq = cursor!.chain.headSeq),
        onFailed: () => sayStopped(),
        onPrepended(records, at) {
          records.forEach((record, i) => applyRecorded(record, at.batchOffset, at.firstIndex + i, at.time));
          noteBatch(at.batchOffset, seqOf(records[0]!) - at.firstIndex, at.firstIndex + records.length, at.time, writerNumber!);
          options.onGap?.();
        },
      });

      // The startup batch: the first checkpoint, a gap, what a truncation cut with the compaction record, this copy's start and writer records.
      const now = clock.now();
      const records: UnchainedRecord[] = [];
      if (result.status === 'empty') {
        const first = buildGateEvidence({ ts: now, phase: 'checkpoint', decisionId: `cp_${randomId()}`, policyHash: options.policyHash, reason: 'first', nextHash: setting });
        records.push({ kind: 'evidence', record: first });
      }
      if (gap !== null) {
        records.push({ kind: 'evidence', record: buildGateEvidence({ ts: now, decisionId: `gap_${randomId()}`, policyHash: options.policyHash, ...gap }) });
      }
      records.push(...lost);
      // A startup switch writes these last, once its announcement is acknowledged (ADR-004 decision 9).
      if (!switchPending) records.push(...startRecordsNow(now));
      let startupFailure: EntryFailure | undefined;
      if (records.length > 0) await writer.writeLocked([
        {
          records: records.map((record) => prepareRecord(record, activeSetting.alg)),
          keys: new Set(),
          durable: true,
          decides: false,
          notAfter: undefined,
          bytes: 0,
          done: (written, at) => {
            written.forEach((record, i) => {
              applyRecorded(record, at.batchOffset, at.firstIndex + i, at.time);
              options.startupCheck?.observe(record);
            });
            noteBatch(at.batchOffset, seqOf(written[0]!), written.length, at.time, writerNumber!);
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
      // Whoever put this file here may have died before its name was on disk.
      if (bytes !== null) await fileOps.fsyncDir(options.dir);
      nameFlushed = true;
      quarantineSeen = quarantineMtime();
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
      const keeps = writer !== undefined && writer.failure !== null;
      if (!keeps) lockOf().release();
      if (failedOpen) {
        state = 'new';
        if (!keeps && ownsWriteLock && ownLock !== undefined) {
          await ownLock.close();
          ownLock = undefined;
        }
        if (fd !== undefined) await closeBoth(fileOps, { fd, flushFd: cursor?.flushFd });
        fd = undefined;
        cursor = undefined;
        writer = undefined;
        // A refused open leaves nothing behind, so the store can be opened again (19-15: after SwitchNeededError).
        view.clear();
        evidence.clear();
        outbox.clear();
        batches.length = 0;
        headSeq = 0;
        fileStartedAt = null;
        fileFirstSeq = null;
        sealedDeletedAt = null;
        snapshotThrough = 0;
        recordsSinceSnapshot = 0;
        flushedSeq = 0;
        nameFlushed = false;
        lastBy.clear();
        alarmGaps.length = 0;
        collecting = null;
        activeSetting = setting;
        switchPending = false;
      }
    }
  };

  // ─── Compaction (19-15) ───────────────────────────────────────────────────

  /** The kept file's batches (`readAfter` below the current file: the drain), indexed once for the files they were judged by. */
  let keptIndex: { readonly judged: string; readonly batches: readonly BatchLocation[] } | null = null;
  const closeKeptReader = (): void => {
    keptIndex = null;
  };

  /**
   * What a verdict on the kept file rests on: the file this copy follows, whether it is moving to another, and the
   * files at both names now. A compaction puts another file at both, this copy's own before it follows the new one.
   */
  const keptJudgedBy = async (): Promise<string> => {
    const journal = await inodeOf(path);
    const { ino, size } = await fileOps.stat(keptPath);
    return [files, movingFile, journal, ino, size].join(' ');
  };

  /**
   * The kept file's batches, by their headers up to the first one that is damaged, when there is one and it is the
   * journal this file's snapshot replaced (by the hash of its last record: another history's evidence is never sent
   * under this one's numbers). Null otherwise; a {@link KeptFileUnreadableError} when it can't be read. A verdict
   * reached while the files were replaced is of neither pair, so it is dropped: `'moved'`, and the caller reads again.
   * With `fresh`, an earlier verdict isn't used either.
   */
  const keptBatches = async (fresh: boolean): Promise<{ readonly fd: number; readonly batches: readonly BatchLocation[] } | 'moved' | null> => {
    if (fresh) keptIndex = null;
    let fd: number | undefined;
    try {
      const judged = await keptJudgedBy();
      fd = await fileOps.open(keptPath, 'r');
      let index = keptIndex;
      if (index?.judged !== judged) {
        const found: BatchLocation[] = [];
        const ours = continues(await openingRestatement(), await lastKeptRecord(keptPath, fileOps));
        const head = new Uint8Array(HEADER_BYTES);
        for (let at = 0; ours; ) {
          if ((await fileOps.readAt(fd, head, at)) < HEADER_BYTES) break;
          const decoded = decodeHeader(head);
          if (!decoded.ok) break;
          found.push({ offset: at, firstSeq: decoded.header.firstSeq, count: decoded.header.count });
          at += HEADER_BYTES + decoded.header.payloadBytes;
        }
        index = { judged, batches: found };
      }
      const moved = (await keptJudgedBy()) !== judged;
      if (!moved) {
        keptIndex = index;
        if (index.batches.length > 0) return { fd, batches: index.batches };
      }
      await fileOps.close(fd).catch(() => undefined);
      return moved ? 'moved' : null;
    } catch (error: unknown) {
      if (fd !== undefined) await fileOps.close(fd).catch(() => undefined);
      if (errorCode(error) === 'ENOENT') return null;
      throw error instanceof KeptFileUnreadableError ? error : new KeptFileUnreadableError(error);
    }
  };

  const sinkEvidenceSeq = (value: unknown): number => {
    const seq = isObject(value) ? value['evidenceSeq'] : undefined;
    return typeof seq === 'number' && Number.isSafeInteger(seq) ? seq : 0;
  };

  /** Compaction's work under the write lock, after catch-up (`compaction.ts`; ADR-001 §4.6 steps 1–3). */
  /** Under the lock: a refusal, or the outcome with the bookkeeping that runs after the lock (`finish`, then `after`). */
  type Locked = CompactOutcome | { readonly outcome: CompactOutcome; readonly finish: () => void; readonly after: () => Promise<void> };

  const compactLocked = async (opts: CompactOptions, draft: SnapshotDraft): Promise<Locked> => {
    // The duty's fence: a copy that lost the duty compacts nothing.
    for (const [key, version] of Object.entries(opts.fence)) {
      const entry = view.get(key);
      if (entry === undefined || (entry.version !== version && entry.alias !== version)) return { done: false, reason: 'lost_duty' };
    }
    // FU-08 (D-19-20): never while a kept file waits.
    if (readCompactionRecord(view.get(COMPACTION_KEY)?.value)?.kept != null) return { done: false, reason: 'kept_waiting' };
    const chain = cursor!.chain;
    if (chain.head === null || chain.evidenceHead === null || recordsSinceSnapshot === 0) return { done: false, reason: 'nothing' };
    // The last batch may be of a copy that died before its fsync. The snapshot goes on from its numbers, and other copies
    // take what is before a snapshot to be on disk.
    // The writer's descriptor: under the lock nothing else flushes through it, and the drain's flush may hang.
    if (!nameFlushed || flushedSeq < chain.headSeq) await flushFollowed(cursor!.fd);
    await freeKeptName();
    const head = { seq: chain.headSeq, hash: chain.head, evidenceSeq: chain.evidenceSeq, evidenceHash: chain.evidenceHead };
    const at = clock.now();
    // The kept file waits for the checkpoint store, and for the sink to have every evidence record it holds.
    const needsKept = opts.checkpoints || sinkEvidenceSeq(view.get('mcpack/sink')?.value) < head.evidenceSeq;
    const kept = needsKept
      ? {
          restatementSeq: head.seq + 1,
          evidenceSeq: head.evidenceSeq + 1,
          replacedHeadSeq: head.seq,
          deadline: keptFileDeadline(at, sealedDeletedAt),
          anchoredSeq: opts.anchoredSeq,
          checkpoints: opts.checkpoints,
        }
      : null;
    const stateNow = new Map<string, unknown>();
    for (const [key, entry] of view) stateNow.set(key, entry.value);
    const events = [...outbox.values()]
      .map((entry) => {
        const { seq: _seq, ...event } = entry.value as Record<string, unknown>;
        return { seq: entry.version, event };
      })
      .sort((a, b) => a.seq - b.seq);
    const snapshot = buildSnapshot(
      { state: stateNow, events, writers: writers.record() },
      { head, setting: activeSetting, at, policyHash: options.policyHash, decisionId: `cp_${randomId()}`, eventsFloor: opts.eventsFloor, kept },
    );
    // The draft's records whose value didn't change since are reused; the delta's are prepared here (option B).
    const sealed = sealSnapshot(snapshot.records, head, activeSetting, at, writerNumber!, draft);

    // §4.6 step 2: the snapshot, fsynced; the journal kept under a second name; the snapshot renamed over it.
    const tmp = join(options.dir, SNAPSHOT_TEMP_FILE);
    await removeDurably(tmp);
    const newFd = await createFileDurably(fileOps, tmp);
    let newFlushFd: number | undefined;
    const locations: BatchLocation[] = [];
    let offset = 0;
    try {
      newFlushFd = await fileOps.open(tmp, 'r');
      for (const batch of sealed.batches) {
        await fileOps.appendAt(newFd, batch.bytes, offset);
        locations.push({ offset, firstSeq: seqOf(batch.records[0]!), count: batch.records.length });
        offset += batch.bytes.length;
      }
      await fileOps.fsync(newFd);
      await linkDurably(fileOps, path, keptPath);
      await renameDurably(fileOps, tmp, path);
    } catch (error: unknown) {
      await closeBoth(fileOps, { fd: newFd, flushFd: newFlushFd });
      throw error;
    }

    // The copy follows the new file (§4.6 step 3): its descriptor, identity, length and chain.
    const old = { ...cursor! };
    const id = stat(path);
    files += 1;
    movingFile = true;
    cursor!.fd = newFd;
    cursor!.flushFd = newFlushFd;
    cursor!.identity = { dev: id.dev, ino: id.ino };
    cursor!.offset = offset;
    cursor!.chain = sealed.chain;

    // §4.6 step 4: nothing to wait for, so the kept file goes at once, before the lock is released (I-1). Released
    // first, another copy could compact meanwhile, and this deletion would remove the new kept file it made. The
    // journal is already replaced, so a failure is reported and doesn't fail the compaction (`finish` must still bring
    // the view to the new file); the next compaction or start deletes the file.
    if (!needsKept) await removeDurably(keptPath).catch((error: unknown) => log(keptFileNotDeletedLine(error)));

    // Option B: the view is brought to the new file after the lock is released, synchronously and before anything
    // else of this copy runs (JournalWriter.exclusive's afterRelease), and the rest after that.
    const finish = (): void => {
      // The view: a value the snapshot restates unchanged keeps its version (CP-1); what it dropped is gone.
      const restated = new Map<string, { readonly seq: number; readonly value: unknown }>();
      const restatedEvents: { readonly seq: number; readonly event: Record<string, unknown> }[] = [];
      for (const batch of sealed.batches) {
        for (const record of batch.records) {
          if (record.kind === 'state') restated.set(record.key, { seq: record.seq, value: record.value });
          else if (record.kind === 'event') restatedEvents.push({ seq: record.seq, event: record.event as unknown as Record<string, unknown> });
        }
      }
      const dropped = new Set<string>();
      for (const key of [...view.keys()]) {
        if (!restated.has(key)) {
          view.delete(key);
          dropped.add(key);
        }
      }
      for (const [key, { seq, value }] of restated) {
        const old = view.get(key);
        // A value restated unchanged is the view's own object (buildSnapshot takes it from the view): it keeps its version.
        if (old === undefined || old.value !== value) view.set(key, { version: seq, alias: undefined, value });
      }
      evidence.clear();
      outbox.clear();
      for (const { seq, event } of restatedEvents) outbox.set(`${OUTBOX_PREFIX}${String(event['eventId'])}`, { version: seq, value: { ...event, seq: 0 } });
      batches.splice(0, batches.length, ...locations);
      movingFile = false;
      headSeq = sealed.chain.headSeq;
      fileStartedAt = at;
      fileFirstSeq = head.seq + 1;
      sealedDeletedAt = null;
      snapshotThrough = snapshot.compaction.throughSeq;
      recordsSinceSnapshot = 0;
      flushedSeq = headSeq;
      nameFlushed = true;
      lastBy.clear();
      closeKeptReader();
      // Queued batches that read what the snapshot dropped fail and retry, as after another copy's write.
      if (dropped.size > 0) revalidate(dropped);
      compactions.count += 1;
      compactions.lastAt = at;
    };
    const after = async (): Promise<void> => {
      await closeBoth(catchUpOps, old);
    };
    return { outcome: { done: true, restatementSeq: head.seq + 1, keptFile: needsKept, bytes: offset }, finish, after };
  };

  /**
   * Compaction (19-15), option B: the costly part, preparing every state
   * record's body digest and frame parts, runs before the write lock, in
   * slices that yield to the event loop. Under the lock the copy catches up
   * (19-08's catch-up: the delta other copies wrote meanwhile), builds the
   * snapshot from the view as it then is, and seals it reusing the draft for
   * every value that didn't change; what changed is prepared there. The
   * result is byte for byte what a snapshot built wholly under the lock is.
   */
  const compact = async (opts: CompactOptions): Promise<CompactOutcome> => {
    ensureOpen();
    if (writer!.failure !== null) return { done: false, reason: 'unavailable' };
    await catchUp();
    // Cheap checks first, so a compaction that won't run drafts nothing; all are checked again under the lock.
    if (readCompactionRecord(view.get(COMPACTION_KEY)?.value)?.kept != null) return { done: false, reason: 'kept_waiting' };
    if (recordsSinceSnapshot === 0) return { done: false, reason: 'nothing' };
    const draft = await draftSnapshot([...view].map(([key, entry]) => [key, entry.value] as const), activeSetting.alg, { timer });
    await opts.afterDraft?.();
    const locked = await writer!.exclusive(
      () => compactLocked(opts, draft),
      (result) => {
        if ('finish' in result) result.finish();
      },
    );
    if (locked === undefined) return { done: false, reason: 'unavailable' };
    if (!('finish' in locked)) return locked;
    await locked.after();
    return locked.outcome;
  };

  // ─── The startup switch (19-15) ───────────────────────────────────────────

  /** The most bytes one of MCPack's own records takes in a payload. */
  const bodyBound = (p: PreparedRecord): number => frameBound(Buffer.byteLength(canonicalise(p.body, { undefinedMembers: 'omit' }), 'utf8') + 64);

  /** Writes MCPack's own records as one batch now (the switch's announcement, its writer record). */
  const writeOwn = (records: readonly UnchainedRecord[], observe: boolean): Promise<readonly JournalRecord[]> =>
    new Promise((resolve, reject) => {
      const prepared = records.map((record) => prepareRecord(record, activeSetting.alg));
      writer!.enqueue({
        records: prepared,
        keys: new Set(records.flatMap((record) => (record.kind === 'state' ? [record.key] : []))),
        durable: true,
        decides: false,
        notAfter: undefined,
        bytes: prepared.reduce((sum, p) => sum + bodyBound(p), 0),
        done: (written, at) => {
          written.forEach((record, i) => {
            applyRecorded(record, at.batchOffset, at.firstIndex + i, at.time);
            if (observe) options.startupCheck?.observe(record);
            if (record.kind === 'evidence' && record.record.phase === 'checkpoint') {
              activeSetting = (record.record as unknown as { nextHash: HashSetting }).nextHash;
            }
          });
          noteBatch(at.batchOffset, seqOf(written[0]!) - at.firstIndex, at.firstIndex + written.length, at.time, writerNumber!);
          resolve(written);
        },
        fail: (failure) =>
          reject(failure.kind === 'failed' ? failure.error : new Error(`MCPack: internal: the journal refused the switch's records (${failure.conflict}).`)),
      });
    });

  const retiredKeys = (): { readonly content: Set<string>; readonly principal: Set<string> } =>
    retiredKeyIds(cursor?.chain.history ?? [], readRetiredRecord(view.get(RETIRED_KEY)?.value));

  /** The announcing batch's records (ADR-004 decision 9, steps 1–2). */
  const announcement = (carried: Readonly<Record<string, HashSetting>> | null): readonly UnchainedRecord[] => {
    ensureOpen();
    if (!switchPending || sameSetting(activeSetting, setting)) throw new Error("MCPack: internal: no startup switch is pending.");
    const old = activeSetting;
    const retired = retiredKeys();
    if (old.contentKeyId !== setting.contentKeyId) retired.content.add(old.contentKeyId);
    if (old.principalKeyId !== setting.principalKeyId) retired.principal.add(old.principalKeyId);
    const records: UnchainedRecord[] = [];
    // State in key order (§2.3): mcpack/carried, then mcpack/retired; then the announcement, under the old setting.
    if (carried !== null) records.push({ kind: 'state', key: CARRIED_KEY, value: { v: 0, items: carried } });
    records.push({ kind: 'state', key: RETIRED_KEY, value: { v: 0, content: [...retired.content].sort(), principal: [...retired.principal].sort() } });
    records.push({
      kind: 'evidence',
      record: buildGateEvidence({ ts: clock.now(), phase: 'checkpoint', decisionId: `cp_${randomId()}`, policyHash: options.policyHash, reason: 'switch', nextHash: setting }),
    });
    return records;
  };

  const announceSwitch = async (input: { readonly carried: Readonly<Record<string, HashSetting>> | null }): Promise<void> => {
    await writeOwn(announcement(input.carried), true);
  };

  const switchBytes = (carried: Readonly<Record<string, HashSetting>> | null): number =>
    announcement(carried).reduce((sum, record) => {
      const bytes = bodyBound(prepareRecord(record, activeSetting.alg));
      if (record.kind === 'state' && record.key === RETIRED_KEY && bytes > MAX_FRAME_BYTES) throw new Error(retiredTooLargeMessage(bytes));
      return sum + bytes;
    }, MAX_FRAME_BYTES + FRAME_PREFIX_BYTES);

  const writeWriterRecord = async (): Promise<void> => {
    ensureOpen();
    if (!switchPending) return;
    await writeOwn(startRecordsNow(clock.now()), false);
    switchPending = false;
  };

  // ─── The store ────────────────────────────────────────────────────────────

  async function* scan(prefix: string, opts: ScanOptions = {}): AsyncIterable<readonly [string, Versioned<unknown>]> {
    ensureOpen();
    if (opts.fresh === true) await catchUp();
    const keys = new Set<string>();
    for (const key of view.keys()) if (key.startsWith(prefix)) keys.add(key);
    for (const key of pending.keys()) if (key.startsWith(prefix)) keys.add(key);
    for (const key of evidence.keys()) if (key.startsWith(prefix)) keys.add(key);
    for (const key of outbox.keys()) if (key.startsWith(prefix)) keys.add(key);
    const sorted = [...keys].sort();
    let left = opts.limit ?? sorted.length;
    for (const key of sorted) {
      if (left <= 0) return;
      const entry = await read(key, opts.onDisk);
      if (entry === undefined) continue;
      left -= 1;
      yield [key, entry] as const;
    }
  }

  /** One page of {@link readAfter}, from the files as they are now; null when they were replaced meanwhile. */
  const readPage = async (seq: number, limit: number, fresh: boolean): Promise<readonly JournalRecord[] | null> => {
    const out: JournalRecord[] = [];
    // 19-15: records before the current file (a snapshot) are in the kept file while it waits; the drain reads its
    // unsent evidence there. Opened for this read only, so a deleted kept file's bytes aren't held open.
    if (fileFirstSeq !== null && seq < fileFirstSeq - 1) {
      const kept = await keptBatches(fresh);
      if (kept === 'moved') return null;
      if (kept !== null) {
        try {
          for (const b of kept.batches) {
            if (b.firstSeq + b.count - 1 <= seq) continue;
            // A damaged batch is passed over: the drain sees the evidence missing by its numbers, and says so.
            const frames = await framesAt(kept.fd, b.offset);
            const records = typeof frames === 'string' ? [] : frames.map(trustedRecord);
            if (records.includes(undefined)) continue;
            for (const record of records as JournalRecord[]) if (seqOf(record) > seq && out.length < limit) out.push(record);
            if (out.length >= limit) return out;
          }
        } catch (error: unknown) {
          throw new KeptFileUnreadableError(error);
        } finally {
          await fileOps.close(kept.fd).catch(() => undefined);
        }
      }
    }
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
        const record = trustedRecord(frame);
        if (record === undefined) throw new Error('MCPack: internal: a durable journal record no longer decodes.');
        if (seqOf(record) > seq && out.length < limit) out.push(record);
      }
    }
    return out;
  };

  /** A page read while the journal's file was replaced is read again: what it lacks would look like evidence that is gone. */
  const readAfter = async (seq: number, opts: { readonly limit?: number; readonly fresh?: boolean } = {}): Promise<readonly JournalRecord[]> => {
    for (;;) {
      ensureOpen();
      if (opts.fresh === true && stop !== null) throw stop;
      const file = files;
      if (!movingFile) {
        const page = await readPage(seq, opts.limit ?? 1024, opts.fresh === true).catch((error: unknown) => {
          if (file === files) throw error;
          return null;
        });
        if (page !== null && file === files) return page;
      } else if (writer!.failure !== null) {
        throw writer!.failure.error;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };

  const close = async (closeOptions: { readonly timeoutMs?: number } = {}): Promise<void> => {
    if (state === 'closed') return;
    const wasOpen = state === 'open';
    state = 'closed';
    if (!wasOpen) return;
    // Bounded (19-07 carry): a write lock another process never releases doesn't hold close forever.
    await writer!.drain({ timeoutMs: closeOptions.timeoutMs ?? options.closeTimeoutMs ?? timeoutMs });
    await catching;
    if (ownsWriteLock) await ownLock?.close();
    await closeBoth(catchUpOps, cursor!);
  };

  /** Resolves once the view and the descriptor are of one file ({@link movingFile}); throws what stopped the copy, or that it closed. */
  const oneFile = async (): Promise<void> => {
    for (ensureOpen(); movingFile; ensureOpen()) {
      if (writer!.failure !== null) throw writer!.failure.error;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };

  return {
    durability: 'durable' as const,
    sharing: 'host' as const,
    clock,
    open,
    async get<T>(key: string, opts?: ReadOptions): Promise<Versioned<T> | undefined> {
      ensureOpen();
      if (opts?.fresh !== true) {
        const found = await read(key, opts?.onDisk);
        if (found !== undefined) return found as Versioned<T>;
      }
      // Fresh, or a miss: a stale hit only makes a later commit conflict, but a stale miss would refuse (a plan
      // another copy just approved, a hold it just made), so a miss catches up first: one stat when nothing is new.
      await catchUp();
      return (await read(key, opts?.onDisk)) as Versioned<T> | undefined;
    },
    async getMany(keys: readonly string[], opts?: Pick<ReadOptions, 'fresh'>): Promise<readonly KeyRead[]> {
      ensureOpen();
      assertStateKeys(keys);
      const found = opts?.fresh === true ? undefined : readStates(keys);
      if (found?.every((key) => key.version !== 0) === true) return found;
      await catchUp();
      return readStates(keys);
    },
    commit,
    commitQueued,
    scan,
    readAfter,
    close,
    async catchUp() {
      ensureOpen();
      await catchUp();
    },
    async flush() {
      if (state === 'open') await writer!.flushQueued();
    },
    get onDiskSeq() {
      return onDiskSeq();
    },
    flushRead: () => flushReadInTurn(),
    untilOnDisk,
    get writerNumber() {
      return writerNumber;
    },
    get headSeq() {
      return headSeq;
    },
    get supersededBy() {
      return supersededBy;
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
        compactions: compactions.count,
        lastCompactionAt: compactions.lastAt ?? (snapshotThrough > 0 ? fileStartedAt : null),
        keptFile: readCompactionRecord(view.get(COMPACTION_KEY)?.value)?.kept != null,
        exclusive: {
          holds: metrics.exclusive.holds,
          maxHoldMs: round3(metrics.exclusive.maxHoldMs),
          maxLockWaitMs: round3(metrics.exclusive.maxLockWaitMs),
        },
      };
    },
    recordMetrics() {
      return sizes.metrics();
    },
    compactionStatus(): CompactionStatus {
      return { bytes: writer?.offset ?? 0, startedAt: fileStartedAt, snapshotBytes: snapshotBytes(), sealedDeletedAt, recordsSinceSnapshot };
    },
    compact,
    async deleteKeptFile(expectedRestatementSeq: number) {
      ensureOpen();
      // I-1: under the write lock, whose catch-up runs first, so no compaction runs meanwhile and the record read is
      // the journal's latest. A compaction since (another copy's, while this one stalled after settling) has a higher
      // restatement seq, and its kept file may hold evidence not yet sent: it stays. Nothing this copy remembers is
      // compared (an inode, say): a settle in another copy or after a restart must delete the file too.
      const removed = await writer!.exclusive(async () => {
        const current = readCompactionRecord(view.get(COMPACTION_KEY)?.value);
        if (current?.restatementSeq !== expectedRestatementSeq || current.kept !== null) return false;
        const standing = await keptStanding();
        if (standing !== 'settled' && standing !== 'in_journal') return false;
        closeKeptReader();
        return removeDurably(keptPath);
      });
      return removed === true;
    },
    async freeBytes() {
      const fs = await fileOps.statfs(options.dir);
      return Number(fs.bavail) * Number(fs.bsize);
    },
    get activeSetting() {
      return activeSetting;
    },
    configuredSetting: setting,
    get switchPending() {
      return switchPending;
    },
    retiredKeys,
    announceSwitch,
    switchBytes,
    writeWriterRecord,
  };
}
