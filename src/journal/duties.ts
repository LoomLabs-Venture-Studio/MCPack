/**
 * Single duties across copies (ADR-001 §4.7 item 8; D-19-21; 19-FORMAT-DRAFT
 * §1, §6.1, §8; plan 19-12; the handover fixes of 19-FIX-duties).
 *
 * Some work must run in one copy of a deployment at a time: the approver
 * listener, hold-event delivery, the evidence drain (with its checkpoints),
 * the expiry sweep and compaction. Each is a **duty** with
 * - a duty lock (the lock module's `duty-<name>` lock, §1), tried every
 *   {@link DUTY_RETRY_MS} (never waited on: try-locks only, D-19-02). One
 *   operation runs on a duty at a time; a retry that comes while a beat runs
 *   waits for that beat, so no retry is lost to one (DU-6);
 * - a heartbeat file, `duties/<name>.hb`, whose modification time the holder
 *   sets every {@link DUTY_HEARTBEAT_MS} (`utimes`, never `fsync`ed). Each
 *   write sets a time later than the copy's last one (the wall clock, or 1 ms
 *   past its last write when that clock stands still or stepped back), so
 *   every beat moves it. The time says only whether the heartbeat moved:
 *   other copies never compare it with their own clocks (I-6);
 * - an epoch in state, `mcpack/duty/<name>` **[INTERNAL]**:
 *   `{ v: 0, epoch, writer, at }` (the listener's also names its `socket`),
 *   written by compare-and-set on every acquisition or takeover, so it only
 *   rises. Work a duty commits carries the epoch record's version in its
 *   `expect` ({@link DutyHandle.fence}): a copy that lost the duty can't
 *   commit as its holder.
 *
 * **Acquisition.** A copy that gets the duty lock catches up, writes the next
 * epoch and starts the work. If the compare-and-set fails, another copy took
 * the duty meanwhile, and the lock is released again.
 *
 * **A freed lock with a live holder beside it** (I-4). The lock frees when its
 * holder exits or dies, but the duty may have been taken over by a copy that
 * runs it without the lock (below). Claiming then would give the duty two
 * holders, so in the step that takes the lock (no wait in between) a copy
 * decides whether the heartbeat may be such a copy's beat: it isn't when it
 * is missing, 0 (a clean stop), a time this copy wrote itself (its own beats,
 * or startup's extend under the drain duty's lock), or one this copy has read
 * standing still for two beats of its steady clock; a copy that has never
 * read it goes by the wall clock (written more than two beats ago).
 * Otherwise it **watches**: it keeps the lock, writes nothing, and reads the
 * heartbeat at its next beats. If the heartbeat moves, a copy beats without
 * the lock: this copy releases it, and the takeover holder takes it at its
 * next beat. If it stands still for two beats, nobody beats: this copy claims.
 * A killed holder's duty therefore still moves at a standby's next retry,
 * after at most two beats of watching.
 *
 * **Takeover** (a paused or stuck holder, ADR-001 §4.7 item 8): when the lock
 * is busy and the heartbeat has stood still for {@link DUTY_LIVENESS_MS}, a
 * copy writes the next epoch (compare-and-set against the record it read
 * before it looked at the heartbeat, so of two copies taking over only one
 * wins) and runs the duty without the lock, trying it every heartbeat until it
 * frees. Its own heartbeat keeps a third copy from taking over too. A takeover
 * writes the heartbeat first and goes ahead only if that write succeeds (I-8):
 * a copy that can't write it can't show it is alive, and two such copies would
 * take the duty from each other in turn. Nothing of that is latched: the next
 * try writes again.
 *
 * **A live holder's heartbeat never waits** (F-1's residual, 19-17). A copy
 * writes the heartbeat in the same step that takes a duty's lock (unless it
 * watches), before its catch-up and its epoch, and then every second while it
 * claims the duty or holds it, whatever else that duty is doing: a catch-up
 * waiting on the journal's write lock (a compaction holds it), its work
 * starting (the listener's health request, the drain's stored position). The
 * heartbeat timer starts before the first round of tries (I-3), so a slow
 * first claim holds back no other duty's beats. The writes are synchronous
 * (`utimes`, no `fsync`), so they never queue behind slow `fsync`s on the I/O
 * thread pool. Only an event loop stalled past the liveness timeout stops
 * them, and such a copy is taken over as a paused one is. (Compaction awaits
 * its file writes; building and sealing its snapshot is one synchronous step,
 * which grows with the state.)
 *
 * **Only a heartbeat that stays still counts** (finding F-1, 19-17; I-6). A
 * standby reads the heartbeat at every beat and times how long it has read the
 * same on its own steady clock (`performance.now()`), from the first read that
 * saw it: a wall-clock step, forward or back, neither hastens nor delays a
 * takeover. A standby that has just started has no such history, so it waits
 * the full liveness timeout of its own reading. The lock reads busy at other
 * moments too: SQLite answers "busy" to two copies trying at once, and a
 * copy's first try of a new lock file creates its table and syncs it while
 * holding the file. So a standby takes over only when
 * - the heartbeat exists (a holder writes it in the step that takes the
 *   lock, so a missing one is a copy taking the lock right now) and has stood
 *   still for the liveness timeout (two beats for a clean stop's 0, which a
 *   live holder overwrites at its next beat);
 * - the same pair, the epoch record's version and the heartbeat's time, was
 *   already seen at an earlier try at least two heartbeats before; and
 * - one more try of the lock, after those reads, still finds it busy, and the
 *   heartbeat hasn't moved since (a copy that took the lock meanwhile has
 *   written it). If that try gets the lock, the copy claims through it.
 * A standby tries as soon as its reading has stood still long enough, so a
 * paused holder is taken over about the liveness timeout (one beat more at
 * most) after its last beat. A holder whose heartbeat can't be written is
 * taken over only by a copy that can write it; its duty moves when its lock
 * frees.
 *
 * **Losing it.** Every retry interval a holder catches up (so an idle holder
 * also notices a higher configuration generation, ADR-001 §4.7 item 10) and
 * reads the epoch record. Its claim is the record's epoch and writer: a claim
 * always writes a higher epoch, so a record with another epoch or another
 * writer is another copy's, and the holder stops its work, then releases the
 * lock. **The fence follows the record** (NEW-1): another copy's compaction
 * restates every key, and a copy that reads the restated journal sees this
 * copy's unchanged record under a new version. A holder that finds its own
 * claim under a new version takes that version for its fence, at its retry
 * and at every beat (from what the copy has already read). **A refused fence
 * is re-read at once** (carry 27, D-20-18): a duty's work that has a commit
 * refused on the fence's key tells the duty ({@link DutyHandle.fenceRefused}),
 * which reads the epoch record again from what the copy has read (the
 * refused commit read the restated journal first) as the duty's next
 * operation: its own claim under a new version renews the fence then, and
 * another copy's claim gives the duty up then, without waiting for a beat or a
 * retry. A refusal the fence didn't cause (the record still has the fence's
 * version) changes nothing. Only such a reported refusal on a stale fence is
 * logged, once while the copy holds the duty ({@link dutyFenceLine}); a
 * renewal at a beat or a retry is silent.
 * A clean stop sets the heartbeat back to 0, so a standby doesn't wait for the
 * liveness timeout behind a lock a paused copy holds; it does so only if the
 * journal still has this copy's claim, its epoch and its writer (N-1; carry
 * 24): a copy that lost the duty without noticing yet must not reset the new
 * holder's heartbeat.
 *
 * **The operator lines** **[DOCUMENTED]** (C4): a takeover
 * ({@link dutyTakeoverLine}), a lost duty ({@link dutyLostLine}), a
 * heartbeat that can't be written ({@link dutyHeartbeatLine}, once per duty),
 * and a fence refused while held ({@link dutyFenceLine}).
 *
 * Duties are idempotent where they can run twice for a moment (a takeover and
 * the old holder's last steps): sink writes by `evidenceSeq`, hold events by
 * `eventId`, sweeps by compare-and-set; fenced commits refuse the rest.
 *
 * The timings are fixed (§6.1 "Not configurable"); the options that change
 * them, the heartbeat I/O and the clocks are for tests.
 *
 * @since v2.0 (Phase 19)
 */
import { promises as fs, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CommitBatch, CommitOptions, CommitResult, Versioned } from '../state/store.js';
import type { LockName, LockProvider } from './locks.js';

/**
 * The single duties (§1, §8), in `metrics().duties`' order.
 *
 * @since v2.0 (Phase 19)
 */
export const DUTY_NAMES = Object.freeze(['listener', 'events', 'drain', 'sweep', 'compaction'] as const);

/** @since v2.0 (Phase 19) */
export type DutyName = (typeof DUTY_NAMES)[number];

/** How often a holder touches its heartbeat file, and a standby reads it (§6.1, not configurable). @since v2.0 (Phase 19) */
export const DUTY_HEARTBEAT_MS = 1_000;

/** A heartbeat that has stood still this long, with the lock still held, lets another copy take over (§6.1). @since v2.0 (Phase 19) */
export const DUTY_LIVENESS_MS = 15_000;

/** How often a copy tries a duty's lock, and a holder catches up and reads its epoch (§6.1). @since v2.0 (Phase 19) */
export const DUTY_RETRY_MS = 5_000;

/** State keys of the duty epochs **[INTERNAL]**. @since v2.0 (Phase 19) */
export const DUTY_KEY_PREFIX = 'mcpack/duty/';

/** A duty's epoch key. @since v2.0 (Phase 19) */
export function dutyKey(name: DutyName): string {
  return `${DUTY_KEY_PREFIX}${name}`;
}

/** A duty's lock (the lock module's `duty-*` names, §1). @since v2.0 (Phase 19) */
export function dutyLockName(name: DutyName): LockName {
  return `duty-${name}`;
}

/** A duty's heartbeat file, `<journal.dir>/duties/<name>.hb` (§1). @since v2.0 (Phase 19) */
export function heartbeatFile(journalDir: string, name: DutyName): string {
  return join(journalDir, 'duties', `${name}.hb`);
}

/**
 * A duty's epoch record **[INTERNAL]**: the epoch, the writer number of the
 * copy that holds it, the gate time it was written, and for the listener the
 * socket path it binds (`mcpack-approve --journal` reads it when the default
 * path doesn't fit, §6.4).
 *
 * @since v2.0 (Phase 19)
 */
export interface DutyRecord {
  readonly v: 0;
  readonly epoch: number;
  readonly writer: number | null;
  readonly at: number;
  readonly socket?: string;
}

/**
 * A stored epoch record, or undefined when there is none or it isn't one
 * (a duty with no valid record starts at epoch 1).
 *
 * @since v2.0 (Phase 19)
 */
export function readDutyRecord(value: unknown): DutyRecord | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const v = value as Partial<DutyRecord>;
  if (v.v !== 0 || !Number.isSafeInteger(v.epoch) || (v.epoch as number) < 1) return undefined;
  return v as DutyRecord;
}

/**
 * The operator line when this copy takes a duty over from a copy whose
 * heartbeat stood still (C4) **[DOCUMENTED]**: the duty, its new epoch, the
 * writer of the epoch it replaced, and how long, by this copy's steady clock,
 * that heartbeat hadn't moved. Logged at every takeover.
 *
 * @since v2.0 (Phase 19)
 */
export function dutyTakeoverLine(name: DutyName, epoch: number, replaced: DutyRecord | undefined, stillMs: number): string {
  const from = replaced === undefined ? 'a copy with no epoch record' : `writer ${replaced.writer ?? 'unknown'}`;
  return `MCPack: took over the ${name} duty at epoch ${epoch} from ${from}, whose heartbeat hadn't moved for ${(stillMs / 1000).toFixed(1)} s.`;
}

/**
 * The operator line when this copy stops holding a duty it held (C4)
 * **[DOCUMENTED]**: another copy wrote a newer epoch (`record`, the one the
 * journal now has), or the journal couldn't be read (`error`). Logged every
 * time; a clean stop, an unregistered duty and a resignation log nothing here.
 *
 * @since v2.0 (Phase 19)
 */
export function dutyLostLine(name: DutyName, epoch: number, cause: { readonly record: DutyRecord | undefined } | { readonly error: string }): string {
  if ('error' in cause) {
    return (
      `MCPack: gave up the ${name} duty at epoch ${epoch}: the journal couldn't be read (${cause.error}); ` +
      'this copy stops its work and takes no duty until it can read the journal again.'
    );
  }
  const now =
    cause.record === undefined ? 'is no longer in the journal' : `was replaced by epoch ${cause.record.epoch} (writer ${cause.record.writer ?? 'unknown'})`;
  return `MCPack: lost the ${name} duty: its epoch ${epoch} ${now}; this copy stops its work and stands by.`;
}

/**
 * The operator line when a duty's heartbeat file can't be written (C4; I-8)
 * **[DOCUMENTED]**: the error's code (or message) and the file. Logged once
 * per duty in a copy, at the first failure.
 *
 * @since v2.0 (Phase 19)
 */
export function dutyHeartbeatLine(name: DutyName, file: string, detail: string): string {
  return (
    `MCPack: the ${name} duty's heartbeat file can't be written (${detail}). Until it can, this copy takes the duty over from no other copy, ` +
    `and while it holds the duty another copy may take it over. Check the owner and permissions of ${file}.`
  );
}

/**
 * The operator warning when a duty's fence went stale while this copy held
 * the duty (NEW-1) **[DOCUMENTED]**: its epoch record was restated under a new
 * version (another copy's compaction), and a commit the duty's work made with
 * the old fence was refused on it. The fence is renewed at once. Logged once
 * while this copy holds the duty (at most once per claim), and only for a
 * refusal the work reported ({@link DutyHandle.fenceRefused}) whose re-read
 * found the record under another version than the refused fence's (carry 27,
 * D-20-18; until 20-02 it was inferred from fences handed out, and could come
 * without a refusal). A fence renewed at a beat or a retry with no refusal
 * reported logs nothing.
 *
 * @since v2.0 (Phase 19); exact since Phase 20 (20-02)
 */
export function dutyFenceLine(name: DutyName, epoch: number): string {
  return (
    `MCPack: warning: the ${name} duty's fence went stale while this copy held it (epoch ${epoch}): its epoch record was restated under a new version, ` +
    "as another copy's compaction does, so commits made with the old fence may have been refused. The fence is renewed; this is logged once while this copy holds the duty."
  );
}

/**
 * Whether a commit made with `fence` in its `expect` was refused on one of
 * the fence's keys (carry 27): what a duty's work reports to
 * {@link DutyHandle.fenceRefused}.
 *
 * @since v2.0 (Phase 20)
 */
export function refusedOnFence(fence: Readonly<Record<string, number>>, result: CommitResult): boolean {
  return !result.ok && Object.keys(fence).some((key) => result.conflict === `version:${key}`);
}

/**
 * What duties need of the file store.
 *
 * @since v2.0 (Phase 19)
 */
export interface DutyStore {
  get<T>(key: string): Promise<Versioned<T> | undefined>;
  commit(batch: CommitBatch, opts?: CommitOptions): Promise<CommitResult>;
  /** Catch up on other copies' batches (a fresh read). */
  catchUp(): Promise<void>;
}

/**
 * The heartbeat files' I/O: the seam in-process tests replace (D-19-35).
 *
 * @since v2.0 (Phase 19)
 */
export interface HeartbeatIo {
  /**
   * Set the file's modification time to `wallMs` (creating it, mode 0600, when missing). Never `fsync`ed. Called
   * without waiting: the real one is synchronous, so a beat never queues behind the I/O thread pool.
   */
  touch(path: string, wallMs: number): void | Promise<void>;
  /** The file's modification time in whole ms since the epoch, or null when it doesn't exist. */
  mtimeMs(path: string): Promise<number | null>;
  /**
   * The same, read at once: a copy that has just taken a duty's lock decides in that step whether to write the
   * heartbeat or watch it (I-4). Without it, the copy claims at once.
   */
  mtimeMsSync?(path: string): number | null;
  /**
   * The time this process last set on the file through this I/O, if any (I-4): its own write, such as startup's
   * extend under the drain duty's lock, is never another copy's beat.
   */
  wrote?(path: string): number | undefined;
}

const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * The heartbeat times this process set through {@link nodeHeartbeatIo}, by
 * file. A journal is opened by one process at a time (RT-17), so these are
 * this copy's own writes.
 */
const written = new Map<string, number>();

/** A file's time in whole ms: what was written (a whole ms) reads back as it was, not a microsecond off. */
const wholeMs = (mtimeMs: number): number => Math.round(mtimeMs);

/**
 * The real heartbeat files.
 *
 * @since v2.0 (Phase 19)
 */
export const nodeHeartbeatIo: HeartbeatIo = Object.freeze({
  touch(path: string, wallMs: number): void {
    // Synchronous on purpose (F-1's residual): a metadata change, no fsync, never behind the I/O thread pool.
    const seconds = wallMs / 1000;
    try {
      utimesSync(path, seconds, seconds);
    } catch (error: unknown) {
      if (codeOf(error) !== 'ENOENT') throw error;
      // First beat: create it (the duties/ directory is 0700, made by dir.ts), then set its time.
      writeFileSync(path, '', { mode: 0o600, flag: 'a' });
      utimesSync(path, seconds, seconds);
    }
    written.set(path, wallMs);
  },
  async mtimeMs(path: string): Promise<number | null> {
    try {
      return wholeMs((await fs.stat(path)).mtimeMs);
    } catch (error: unknown) {
      if (codeOf(error) === 'ENOENT') return null;
      throw error;
    }
  },
  mtimeMsSync(path: string): number | null {
    try {
      return wholeMs(statSync(path).mtimeMs);
    } catch (error: unknown) {
      if (codeOf(error) === 'ENOENT') return null;
      throw error;
    }
  },
  wrote: (path: string): number | undefined => written.get(path),
});

/**
 * One duty as its work sees it.
 *
 * @since v2.0 (Phase 19)
 */
export interface DutyHandle {
  readonly name: DutyName;
  /** Whether this copy holds the duty now. */
  readonly held: boolean;
  /** Whether it also holds the duty lock (false after a takeover, until the paused holder's lock frees). */
  readonly lockHeld: boolean;
  /** The epoch this copy holds, or the last one it read. */
  readonly epoch: number;
  /** Takeovers this copy made (§8). */
  readonly takeovers: number;
  /**
   * Reported refusals the duty's re-read put down to the fence (carry 27): the record restated under another version,
   * or another copy's claim. Since this copy started; `metrics().duties.<name>.fenceRefusals` reads it (draft §9, 20-10).
   * Every duty but the listener reports its refused commits; the listener makes no fenced commit, so its count stays 0.
   */
  readonly fenceRefusals: number;
  /**
   * The epoch record's version for a commit's `expect`, so a lost duty can't commit as holder; null when not held.
   * It follows the record when another copy's compaction restates it (NEW-1).
   */
  fence(): Readonly<Record<string, number>> | null;
  /**
   * A commit made with `fence` (this duty's, from {@link DutyHandle.fence}) was refused on the fence's key
   * ({@link refusedOnFence}), or a fence read fresh was no longer current (carry 27, D-20-18). The duty reads its
   * epoch record again as its next operation, without waiting for a beat or a retry: its own claim under a new version
   * renews the fence (the first such refusal of a claim logs {@link dutyFenceLine}), another copy's claim gives the
   * duty up. Returns at once: the re-read may stop the duty's work, which may wait for the caller. A fence of an
   * earlier claim, or while the duty isn't held, is ignored.
   */
  fenceRefused(fence: Readonly<Record<string, number>>): void;
}

/**
 * Why a duty's work stops: another copy took it (`lost`), the copy gives up
 * every duty for a higher generation (`resigned`), or the copy or the duty is
 * stopping (`stopped`).
 *
 * @since v2.0 (Phase 19)
 */
export type DutyStopReason = 'lost' | 'resigned' | 'stopped';

/**
 * The work of one duty.
 *
 * @since v2.0 (Phase 19)
 */
export interface DutyWork {
  /** This copy now holds the duty. */
  start(duty: DutyHandle): void | Promise<void>;
  /** It no longer does: stop, and resolve once nothing of it runs (the lock is released after). */
  stop(reason: DutyStopReason): void | Promise<void>;
  /** Every heartbeat while held (the listener checks its socket). */
  beat?(duty: DutyHandle): void | Promise<void>;
}

/**
 * Options of {@link createDuties}. Only `journalDir`, `locks`, `store`,
 * `writer` and `gateNow` are for production; the rest are test seams.
 *
 * @since v2.0 (Phase 19)
 */
export interface DutiesOptions {
  readonly journalDir: string;
  readonly locks: LockProvider;
  readonly store: DutyStore;
  /** This copy's writer number. */
  readonly writer: () => number | null;
  /** The gate's time (`at` in the epoch record). */
  readonly gateNow: () => number;
  readonly heartbeat?: HeartbeatIo;
  /** The wall clock the heartbeat files' times are written from; default `Date.now`. */
  readonly wallNow?: () => number;
  /** The steady clock a heartbeat's stillness is timed on (I-6); default `performance.now`. */
  readonly monoNow?: () => number;
  /** Run the heartbeat and retry timers; default true. Tests drive {@link Duties.tick} and {@link Duties.beat}. */
  readonly timers?: boolean;
  readonly heartbeatMs?: number;
  readonly livenessMs?: number;
  readonly retryMs?: number;
  /** The operator log; default `console.error`. */
  readonly log?: (line: string) => void;
}

/**
 * One duty in `metrics().duties` (§8; `fenceRefusals` since draft §9, 20-10).
 *
 * @since v2.0 (Phase 20)
 */
export interface DutyMetrics {
  readonly held: boolean;
  readonly epoch: number;
  readonly takeovers: number;
  readonly fenceRefusals: number;
}

/**
 * The duties of one copy.
 *
 * @since v2.0 (Phase 19)
 */
export interface Duties {
  /** Add a duty's work (once per name until unregistered); it is tried at once when the duties run. */
  register(name: DutyName, work: DutyWork, options?: { readonly socket?: string }): DutyHandle;
  /**
   * Stop a duty's work and release it, so another copy takes it at its next try. Its metrics keep their last values,
   * and a registration again goes on from them (20-11a).
   */
  unregister(name: DutyName): Promise<void>;
  /** Whether this copy holds the duty now. */
  held(name: DutyName): boolean;
  /** The heartbeat timer, the first round (every registered duty tried), then the retry timer. */
  start(): Promise<void>;
  /** One retry round (tests; the timer runs it every retry interval). */
  tick(): Promise<void>;
  /** One heartbeat round (tests; the timer runs it every heartbeat): holders write, standbys read. */
  beat(): Promise<void>;
  /** Give up every duty and never take one again (a higher generation started). */
  resign(): Promise<void>;
  /** A clean stop: every duty's work stopped and released. Idempotent. */
  stop(): Promise<void>;
  /** §8 `duties`, with each handle's {@link DutyHandle.fenceRefusals} (draft §9); an unregistered duty's last values. */
  metrics(): Readonly<Record<DutyName, DutyMetrics>>;
}

/** The heartbeat's time as a copy last read it (I-6). */
interface Reading {
  readonly beatAt: number | null;
  /** When (steady clock) this copy first read that time. */
  readonly since: number;
  /** A beat tried the duty once this reading had stood still long enough (it doesn't try again on the same reading). */
  tried: boolean;
}

interface Slot {
  readonly name: DutyName;
  readonly work: DutyWork;
  readonly socket: string | undefined;
  readonly file: string;
  readonly handle: DutyHandle;
  held: boolean;
  lockHeld: boolean;
  epoch: number;
  version: number;
  takeovers: number;
  /**
   * What runs on the duty: one operation at a time. A beat finding one running skips its turn; a retry waits for a
   * beat or a refusal's re-read, and skips its turn behind a retry or a stop; a refusal's re-read waits for any.
   */
  busy: 'retry' | 'beat' | 'refused' | 'stop' | undefined;
  /** Resolves when the running operation ends. */
  idle: Promise<void>;
  removed: boolean;
  /** What a try last saw while the lock was busy (F-1): the epoch record's version, the heartbeat's time, and since when (steady clock). */
  seen: { readonly version: number; readonly beatAt: number | null; readonly since: number } | undefined;
  /** The heartbeat as this copy last read it while not holding the duty (I-6). */
  reading: Reading | undefined;
  /** Holding the lock without claiming: the heartbeat's time when the lock was taken, watched for another copy's beat (I-4). */
  watching: { readonly beatAt: number } | undefined;
  /** Claiming through the lock (F-1's residual): from the lock until the claim settles, the heartbeat is this copy's. */
  claiming: boolean;
  /** The last heartbeat time this copy wrote (I-6: each write is later, so every beat moves the heartbeat). */
  wrote: number;
  /** The versions this claim's fence has named (carry 27): a reported refusal of any other fence isn't this claim's. */
  fences: Set<number>;
  /** The fence-refused warning was logged for this claim (NEW-1). */
  fenceWarned: boolean;
  /** {@link DutyHandle.fenceRefusals}. */
  fenceRefusals: number;
}

/**
 * The duties of one copy (module comment). Nothing runs until
 * {@link Duties.start}.
 *
 * @since v2.0 (Phase 19)
 */
export function createDuties(options: DutiesOptions): Duties {
  const { locks, store } = options;
  const hb = options.heartbeat ?? nodeHeartbeatIo;
  const wallNow = options.wallNow ?? Date.now;
  const monoNow = options.monoNow ?? (() => performance.now());
  const heartbeatMs = options.heartbeatMs ?? DUTY_HEARTBEAT_MS;
  const livenessMs = options.livenessMs ?? DUTY_LIVENESS_MS;
  const retryMs = options.retryMs ?? DUTY_RETRY_MS;
  const log = options.log ?? ((line: string) => console.error(line));
  const slots = new Map<DutyName, Slot>();
  /**
   * Duties unregistered (the approver listener closed; 20-11a: a shutdown gives up four at once), so `metrics()`
   * keeps their last values, and a duty registered again goes on counting: since this copy started (draft §9).
   */
  const retired = new Map<DutyName, Slot>();
  let started = false;
  let resigned = false;
  let closed = false;
  let resigning: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  let retryTimer: ReturnType<typeof setInterval> | undefined;
  let beatTimer: ReturnType<typeof setInterval> | undefined;
  const logged = new Set<string>();

  /** Log `line` once per `key` (the line itself by default). */
  const logOnce = (line: string, key = line): void => {
    if (logged.has(key)) return;
    logged.add(key);
    log(line);
  };

  const tryLock = (slot: Slot): boolean => {
    try {
      return locks.tryExclusive(dutyLockName(slot.name));
    } catch (error: unknown) {
      logOnce(`MCPack: the ${slot.name} duty's lock can't be used: ${messageOf(error)}`);
      return false;
    }
  };

  const releaseLock = (slot: Slot): void => {
    slot.watching = undefined;
    if (!slot.lockHeld) return;
    slot.lockHeld = false;
    try {
      locks.release(dutyLockName(slot.name));
    } catch {
      // Closed lock files release everything anyway.
    }
  };

  /** A heartbeat write failed: logged once per duty (I-8), never latched. */
  const heartbeatFailed = (slot: Slot, error: unknown): void => {
    const code = codeOf(error);
    logOnce(dutyHeartbeatLine(slot.name, slot.file, typeof code === 'string' ? code : messageOf(error)), `heartbeat ${slot.name}`);
  };

  /** The time a beat sets: the wall clock, but always after this copy's last write, so every beat moves the heartbeat (I-6). */
  const beatTime = (slot: Slot): number => (slot.wrote = Math.max(wallNow(), slot.wrote + 1));

  /** Set the heartbeat's time now, without waiting (F-1's residual). */
  const write = (slot: Slot, at: number): void => {
    try {
      const pending = hb.touch(slot.file, at);
      if (pending !== undefined) void pending.catch((error: unknown) => heartbeatFailed(slot, error));
    } catch (error: unknown) {
      heartbeatFailed(slot, error);
    }
  };

  /** A beat: the heartbeat moves. */
  const touch = (slot: Slot): void => write(slot, beatTime(slot));

  /** A beat that reports whether it was written (I-8: a takeover needs it). */
  const touchChecked = async (slot: Slot): Promise<boolean> => {
    try {
      await hb.touch(slot.file, beatTime(slot));
      return true;
    } catch (error: unknown) {
      heartbeatFailed(slot, error);
      return false;
    }
  };

  /** Note the heartbeat's time as read at `now` (steady clock): the reading it belongs to, new when the time moved (I-6). */
  const observe = (slot: Slot, beatAt: number | null, now: number): Reading => {
    let reading = slot.reading;
    if (reading === undefined || reading.beatAt !== beatAt) slot.reading = reading = { beatAt, since: now, tried: false };
    return reading;
  };

  /** How long a heartbeat must stand still for a takeover: the liveness timeout, or two beats for a clean stop's 0. */
  const stillNeeded = (beatAt: number): number => (beatAt === 0 ? 2 * heartbeatMs : livenessMs);

  const readRecord = async (slot: Slot): Promise<{ readonly record: DutyRecord | undefined; readonly version: number }> => {
    const found = await store.get<unknown>(dutyKey(slot.name));
    const record = readDutyRecord(found?.value);
    if (record !== undefined && !slot.held) slot.epoch = record.epoch;
    return { record, version: found?.version ?? 0 };
  };

  /** Whether `record` is this copy's claim: its epoch and its writer (a claim always writes a higher epoch). */
  const ours = (slot: Slot, record: DutyRecord | undefined): record is DutyRecord =>
    record !== undefined && record.epoch === slot.epoch && record.writer === options.writer();

  /** Whether the journal still has this copy's claim, its epoch and its writer (N-1; carry 24); false when it can't be read. */
  const epochCurrent = async (slot: Slot): Promise<boolean> => {
    try {
      await store.catchUp();
      return ours(slot, readDutyRecord((await store.get<unknown>(dutyKey(slot.name)))?.value));
    } catch {
      return false;
    }
  };

  /**
   * Write the next epoch against `version` and start the work; false when another copy wrote first. A claim through
   * the lock has written the heartbeat when it took the lock; a takeover writes it first and needs it written (I-8).
   */
  const claim = async (slot: Slot, current: DutyRecord | undefined, version: number, takeover?: { readonly stillMs: number }): Promise<boolean> => {
    // A copy that can't write the heartbeat can't show it is alive, and two such copies would take turns.
    if (takeover !== undefined && !(await touchChecked(slot))) return false;
    const epoch = (current?.epoch ?? 0) + 1;
    const value: DutyRecord = {
      v: 0,
      epoch,
      writer: options.writer(),
      at: options.gateNow(),
      ...(slot.socket === undefined ? {} : { socket: slot.socket }),
    };
    const key = dutyKey(slot.name);
    const done = await store.commit({ expect: { [key]: version }, put: { [key]: value } });
    if (!done.ok) return false;
    const mine = await store.get<unknown>(key);
    if (mine === undefined || readDutyRecord(mine.value)?.epoch !== epoch) return false;
    slot.epoch = epoch;
    slot.version = mine.version;
    slot.held = true;
    slot.seen = undefined;
    slot.reading = undefined;
    slot.fences = new Set([mine.version]);
    slot.fenceWarned = false;
    // Counted with the epoch, before the work starts (the listener's may wait on a health request).
    if (takeover !== undefined) {
      slot.takeovers += 1;
      log(dutyTakeoverLine(slot.name, epoch, current, takeover.stillMs));
    }
    if (resigned || closed || slot.removed) {
      // Stopped while claiming: hand it straight back.
      slot.held = false;
      return true;
    }
    try {
      await slot.work.start(slot.handle);
    } catch (error: unknown) {
      logOnce(`MCPack: the ${slot.name} duty couldn't start: ${messageOf(error)}`);
    }
    return true;
  };

  /**
   * The journal has this copy's claim under `version` (NEW-1): the fence
   * follows it. Another copy's compaction restates the record under a new
   * version. Silent: only a refusal the work reports is logged (carry 27).
   */
  const renew = (slot: Slot, version: number): void => {
    if (version === slot.version) return;
    slot.version = version;
    slot.fences.add(version);
  };

  /**
   * Stop the work, then release the lock; for a clean stop, set the heartbeat
   * back to 0 first while the epoch is still this copy's (N-1). A lost duty is
   * no longer held while its work stops (its fence refuses at once); a duty
   * given up stays held until its work has stopped, so its last steps (the
   * drain's shutdown checkpoint) are the holder's.
   */
  const giveUp = async (slot: Slot, reason: DutyStopReason): Promise<void> => {
    if (!slot.held) {
      releaseLock(slot);
      return;
    }
    if (reason === 'lost') slot.held = false;
    try {
      await slot.work.stop(reason);
    } catch {
      // The work's own failure; the duty is released all the same.
    }
    slot.held = false;
    if (reason !== 'lost' && (await epochCurrent(slot))) write(slot, 0);
    releaseLock(slot);
  };

  /**
   * A commit with the fence naming `version` was refused on it (carry 27): read
   * the epoch record from what the copy has read (the refused commit read the
   * restated journal first; no catch-up). Another copy's claim gives the duty
   * up; this copy's under another version renews the fence, and the first
   * such refusal of the claim is logged; under the same version, the refusal
   * wasn't the fence's (a batch it shared the key with failed), so nothing
   * changes. An unreadable record is the retry's to act on.
   */
  const reread = async (slot: Slot, version: number): Promise<void> => {
    if (!slot.held || resigned || closed || slot.removed) return;
    let found: Versioned<unknown> | undefined;
    try {
      found = await store.get<unknown>(dutyKey(slot.name));
    } catch {
      return;
    }
    const record = readDutyRecord(found?.value);
    if (!ours(slot, record)) {
      slot.fenceRefusals += 1;
      log(dutyLostLine(slot.name, slot.epoch, { record }));
      await giveUp(slot, 'lost');
      return;
    }
    if (found!.version === version) return;
    slot.fenceRefusals += 1;
    renew(slot, found!.version);
    if (slot.fenceWarned) return;
    slot.fenceWarned = true;
    log(dutyFenceLine(slot.name, slot.epoch));
  };

  /**
   * Claim through the lock this copy holds: the heartbeat at once, before the
   * catch-up (F-1's residual), so a copy beside it sees a live holder whatever
   * the catch-up and the claim then take; then the next epoch.
   */
  const claimLocked = async (slot: Slot): Promise<void> => {
    slot.watching = undefined;
    slot.claiming = true;
    touch(slot);
    let won = false;
    try {
      await store.catchUp();
      const { record, version } = await readRecord(slot);
      won = await claim(slot, record, version);
    } catch {
      won = false;
    } finally {
      slot.claiming = false;
    }
    if (!won || !slot.held) releaseLock(slot);
  };

  /** Whether a heartbeat at `beatAt`, read when this copy took the lock, may be a lockless holder's beat (I-4, module comment). */
  const mayBeBeating = (slot: Slot, beatAt: number): boolean => {
    const reading = slot.reading;
    // Never read by this copy: only the wall clock can tell how recent it is.
    if (reading === undefined) return wallNow() - beatAt <= 2 * heartbeatMs;
    // Moved since this copy last read it, or not yet still for two beats.
    return reading.beatAt !== beatAt || monoNow() - reading.since < 2 * heartbeatMs;
  };

  /**
   * This copy has just taken the duty's lock: claim at once, or watch when
   * another copy may still be beating without the lock (I-4). Decided in this
   * step, with no wait between the lock and the heartbeat write.
   */
  const claimWithLock = async (slot: Slot): Promise<void> => {
    slot.seen = undefined;
    slot.lockHeld = true;
    let beatAt: number | null | undefined;
    try {
      beatAt = hb.mtimeMsSync?.(slot.file);
    } catch {
      // Unreadable: claim, as without the reader.
    }
    const own = beatAt === slot.wrote || beatAt === hb.wrote?.(slot.file);
    if (beatAt !== undefined && beatAt !== null && beatAt !== 0 && !own && mayBeBeating(slot, beatAt)) {
      slot.watching = { beatAt };
      observe(slot, beatAt, monoNow());
      return;
    }
    await claimLocked(slot);
  };

  /**
   * One look while watching (I-4), at every beat and retry: a heartbeat that
   * moved is another copy's beat, so this copy leaves the lock to it (it tries
   * the lock every beat); one still for two beats (steady clock) is nobody's,
   * so this copy claims. An unreadable one is claimed through, as before.
   */
  const watch = async (slot: Slot, watching: { readonly beatAt: number }): Promise<void> => {
    let beatAt: number | null;
    try {
      beatAt = await hb.mtimeMs(slot.file);
    } catch {
      await claimLocked(slot);
      return;
    }
    const reading = observe(slot, beatAt, monoNow());
    if (beatAt !== watching.beatAt) {
      releaseLock(slot);
      return;
    }
    if (monoNow() - reading.since >= 2 * heartbeatMs) await claimLocked(slot);
  };

  /** One retry for one duty (module comment). */
  const retry = async (slot: Slot): Promise<void> => {
    if (resigned || closed || slot.removed) return;
    if (slot.held) {
      // Duty holders poll: catch up (a higher generation drains this copy), then compare epochs.
      let current: DutyRecord | undefined;
      let version: number;
      try {
        await store.catchUp();
        ({ record: current, version } = await readRecord(slot));
      } catch (error: unknown) {
        // The journal failed: this copy can't hold a duty.
        log(dutyLostLine(slot.name, slot.epoch, { error: messageOf(error) }));
        await giveUp(slot, 'lost');
        return;
      }
      if (!ours(slot, current)) {
        log(dutyLostLine(slot.name, slot.epoch, { record: current }));
        await giveUp(slot, 'lost');
        return;
      }
      renew(slot, version);
      if (!slot.lockHeld && tryLock(slot)) slot.lockHeld = true;
      return;
    }
    if (slot.watching !== undefined) {
      await watch(slot, slot.watching);
      return;
    }
    if (tryLock(slot)) {
      await claimWithLock(slot);
      return;
    }
    // The lock is busy. The record first, then the heartbeat: a copy that claims in between changes the record's version.
    try {
      await store.catchUp();
      const { record, version } = await readRecord(slot);
      const beatAt = await hb.mtimeMs(slot.file);
      const now = monoNow();
      const stillMs = now - observe(slot, beatAt, now).since;
      // F-1: remember what this try saw, and since when it has looked the same.
      const before = slot.seen;
      const same = before !== undefined && before.version === version && before.beatAt === beatAt;
      if (!same) slot.seen = { version, beatAt, since: now };
      // No heartbeat at all: a holder writes it in the step that takes the lock, so this is a copy taking it now.
      if (beatAt === null || stillMs < stillNeeded(beatAt)) return;
      // Still long enough, but a copy that took the lock a moment ago looks the same: only a pair that stayed still counts.
      if (!same || now - before.since < 2 * heartbeatMs) return;
      // Busy may have been another copy's own try at that moment (SQLite tells both "busy"): one more try first.
      if (tryLock(slot)) {
        await claimWithLock(slot);
        return;
      }
      // Still busy. A copy that took the lock since has written its heartbeat by now.
      if ((await hb.mtimeMs(slot.file)) !== beatAt) return;
      await claim(slot, record, version, { stillMs });
    } catch {
      // An unreadable heartbeat or a failed journal: no takeover.
    }
  };

  /**
   * One heartbeat for one duty. A holder tries the lock it lacks and runs the
   * work's check; a watching copy looks again (I-4); a standby reads the
   * heartbeat (I-6), so it times stillness from within a beat of the last
   * write, and tries the duty once as soon as that reading has stood still
   * long enough rather than at its next retry.
   */
  const beatOne = async (slot: Slot): Promise<void> => {
    if (resigned || closed || slot.removed) return;
    if (slot.held) {
      if (!slot.lockHeld && tryLock(slot)) slot.lockHeld = true;
      // NEW-1: the fence follows a restated record from what this copy has read, without a catch-up (a commit refused
      // for a stale fence read the restated journal first). Another epoch is the retry's to act on.
      try {
        const found = await store.get<unknown>(dutyKey(slot.name));
        if (found !== undefined && ours(slot, readDutyRecord(found.value))) renew(slot, found.version);
      } catch {
        // The retry reads it again.
      }
      try {
        await slot.work.beat?.(slot.handle);
      } catch {
        // The work's own check; it retries at the next beat.
      }
      return;
    }
    if (!started) return;
    if (slot.watching !== undefined) {
      await watch(slot, slot.watching);
      return;
    }
    let beatAt: number | null;
    try {
      beatAt = await hb.mtimeMs(slot.file);
    } catch {
      // Unreadable: the next beat reads again.
      return;
    }
    const reading = observe(slot, beatAt, monoNow());
    if (beatAt === null || reading.tried || monoNow() - reading.since < stillNeeded(beatAt)) return;
    reading.tried = true;
    await retry(slot);
  };

  /** Run `op` on the slot as `kind` unless an operation is running there. */
  const exclusive = async (slot: Slot, kind: NonNullable<Slot['busy']>, op: (slot: Slot) => Promise<void>): Promise<void> => {
    if (slot.busy !== undefined) return;
    slot.busy = kind;
    let done!: () => void;
    slot.idle = new Promise<void>((resolve) => (done = resolve));
    try {
      await op(slot);
    } finally {
      slot.busy = undefined;
      done();
    }
  };

  /** Wait for whatever runs on the slot, then run `op` as `kind` (a stop, or a refusal's re-read). */
  const after = async (slot: Slot, op: (slot: Slot) => Promise<void>, kind: 'stop' | 'refused' = 'stop'): Promise<void> => {
    while (slot.busy !== undefined) await slot.idle;
    await exclusive(slot, kind, op);
  };

  /**
   * One retry. A beat running on the slot (a standby's heartbeat read, a holder's work check) is waited for, then
   * the retry runs: a retry is never lost to a beat. The heartbeat timer starts before the retry timer (I-3), so
   * every fifth beat comes just ahead of a retry; skipping that retry held a killed holder's duty back a whole retry
   * interval (DU-6). A refusal's re-read is waited for the same way (carry 27). A retry or a stop running already
   * does the retry's work, or makes it moot.
   */
  const retryAfterBeat = async (slot: Slot): Promise<void> => {
    while (slot.busy === 'beat' || slot.busy === 'refused') await slot.idle;
    await exclusive(slot, 'retry', retry);
  };

  const tick = async (): Promise<void> => {
    await Promise.all([...slots.values()].map(retryAfterBeat));
  };

  const beat = async (): Promise<void> => {
    // Every heartbeat first, whatever runs on the slot (F-1's residual): a catch-up or a work's start never holds one back.
    if (!resigned && !closed) {
      for (const slot of slots.values()) if (slot.held || slot.claiming) touch(slot);
    }
    await Promise.all([...slots.values()].map((slot) => exclusive(slot, 'beat', beatOne)));
  };

  const stopTimers = (): void => {
    clearInterval(retryTimer);
    clearInterval(beatTimer);
    retryTimer = undefined;
    beatTimer = undefined;
  };

  return {
    register(name, work, registerOptions = {}) {
      if (slots.has(name)) throw new Error(`MCPack: internal: the ${name} duty is already registered.`);
      const before = retired.get(name);
      retired.delete(name);
      const slot: Slot = {
        name,
        work,
        socket: registerOptions.socket,
        file: heartbeatFile(options.journalDir, name),
        handle: undefined as unknown as DutyHandle,
        held: false,
        lockHeld: false,
        // The last epoch read, the takeovers and refused fences since this copy started: a re-registration goes on.
        epoch: before?.epoch ?? 0,
        version: 0,
        takeovers: before?.takeovers ?? 0,
        busy: undefined,
        idle: Promise.resolve(),
        removed: false,
        seen: undefined,
        reading: undefined,
        watching: undefined,
        claiming: false,
        wrote: 0,
        fences: new Set(),
        fenceWarned: false,
        fenceRefusals: before?.fenceRefusals ?? 0,
      };
      (slot as { handle: DutyHandle }).handle = Object.freeze({
        name,
        get held() {
          return slot.held;
        },
        get lockHeld() {
          return slot.held && slot.lockHeld;
        },
        get epoch() {
          return slot.epoch;
        },
        get takeovers() {
          return slot.takeovers;
        },
        get fenceRefusals() {
          return slot.fenceRefusals;
        },
        fence: () => (slot.held ? Object.freeze({ [dutyKey(name)]: slot.version }) : null),
        fenceRefused: (fence: Readonly<Record<string, number>>) => {
          const version = fence[dutyKey(name)];
          if (version === undefined || !slot.held || !slot.fences.has(version)) return;
          void after(slot, (s) => reread(s, version), 'refused');
        },
      });
      slots.set(name, slot);
      if (started && !resigned && !closed) void exclusive(slot, 'retry', retry);
      return slot.handle;
    },
    async unregister(name) {
      const slot = slots.get(name);
      if (slot === undefined) return;
      slot.removed = true;
      slots.delete(name);
      retired.set(name, slot);
      await after(slot, (s) => giveUp(s, 'stopped'));
    },
    held: (name) => slots.get(name)?.held === true,
    async start() {
      if (started || closed) return;
      started = true;
      const timers = options.timers !== false;
      // Heartbeats from the start (I-3): a slow first round (a catch-up behind another copy's compaction, a work that
      // starts slowly) holds back no beat of the duties it has taken or is claiming.
      if (timers && !resigned) {
        beatTimer = setInterval(() => void beat(), heartbeatMs);
        beatTimer.unref();
      }
      await tick();
      // Resigned or stopped during the first round: no timer outlives it.
      if (!timers || resigned || closed) {
        stopTimers();
        return;
      }
      retryTimer = setInterval(() => void tick(), retryMs);
      retryTimer.unref();
    },
    tick,
    beat,
    // 20-RV-10: a second call, while the first still runs or after it, gets the first's promise: it resolves only
    // once the work has stopped and the locks are released. A resignation after a stop began shares the stop's.
    resign() {
      if (resigning !== undefined) return resigning;
      if (closed) return stopping ?? Promise.resolve();
      resigned = true;
      stopTimers();
      resigning = Promise.all([...slots.values()].map((slot) => after(slot, (s) => giveUp(s, 'resigned')))).then(() => undefined);
      return resigning;
    },
    stop() {
      if (stopping !== undefined) return stopping;
      closed = true;
      stopTimers();
      stopping = Promise.all([...slots.values()].map((slot) => after(slot, (s) => giveUp(s, 'stopped')))).then(() => undefined);
      return stopping;
    },
    metrics() {
      const out = {} as Record<DutyName, DutyMetrics>;
      for (const name of DUTY_NAMES) {
        const slot = slots.get(name) ?? retired.get(name);
        out[name] = Object.freeze({ held: slot?.held === true, epoch: slot?.epoch ?? 0, takeovers: slot?.takeovers ?? 0, fenceRefusals: slot?.fenceRefusals ?? 0 });
      }
      return Object.freeze(out);
    },
  };
}
