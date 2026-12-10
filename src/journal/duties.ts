/**
 * Single duties across copies (ADR-001 §4.7 item 8; D-19-21; 19-FORMAT-DRAFT
 * §1, §6.1, §8; plan 19-12).
 *
 * Some work must run in one copy of a deployment at a time: the approver
 * listener, hold-event delivery, the evidence drain (with its checkpoints),
 * the expiry sweep and compaction. Each is a **duty** with
 * - a duty lock (the lock module's `duty-<name>` lock, §1), tried every
 *   {@link DUTY_RETRY_MS} (never waited on: try-locks only, D-19-02);
 * - a heartbeat file, `duties/<name>.hb`, whose modification time the holder
 *   sets every {@link DUTY_HEARTBEAT_MS} (`utimes`, never `fsync`ed);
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
 * **Takeover** (a paused or stuck holder, ADR-001 §4.7 item 8): when the lock
 * is busy and the heartbeat is older than {@link DUTY_LIVENESS_MS}, a copy
 * writes the next epoch (compare-and-set against the record
 * it read before it looked at the heartbeat, so of two copies taking over only
 * one wins) and runs the duty without the lock, trying it every heartbeat
 * until it frees. Its own heartbeat keeps a third copy from taking over too.
 *
 * **A live holder's heartbeat never waits** (F-1's residual, 19-17). A copy
 * writes the heartbeat in the same step that takes a duty's lock, before its
 * catch-up and its epoch, and then every second while it claims the duty or
 * holds it, whatever else that duty is doing: a catch-up waiting on the
 * journal's write lock (a compaction holds it), its work starting (the
 * listener's health request, the drain's stored position). The writes are
 * synchronous (`utimes`, no `fsync`), so they never queue behind slow
 * `fsync`s on the I/O thread pool. Only an event loop stalled past the
 * liveness timeout stops them, and such a copy is taken over as a paused one
 * is. (Compaction awaits its file writes; building and sealing its snapshot
 * is one synchronous step, which grows with the state.)
 *
 * **Only a heartbeat that stays still counts** (finding F-1, 19-17). The lock
 * reads busy at other moments too: SQLite answers "busy" to two copies
 * trying at once, and a copy's first try of a new lock file creates its table
 * and syncs it while holding the file. So a standby takes over only when
 * - the heartbeat exists (a holder writes it in the step that takes the
 *   lock, so a missing one is a copy taking the lock right now) and is older
 *   than the liveness timeout;
 * - the same pair, the epoch record's version and the heartbeat's time, was
 *   already seen at an earlier try at least two heartbeats before; and
 * - one more try of the lock, after those reads, still finds it busy, and the
 *   heartbeat hasn't moved since (a copy that took the lock meanwhile has
 *   written it). If that try gets the lock, the copy claims through it.
 * Standbys look at every retry, so a paused holder is still taken over within
 * the liveness timeout plus one retry. A holder whose heartbeat can't be
 * written at all isn't taken over: its duty moves when its lock frees.
 *
 * **Losing it.** Every retry interval a holder catches up (so an idle holder
 * also notices a higher configuration generation, ADR-001 §4.7 item 10) and
 * reads the epoch. On a newer one it stops its work, then releases the lock.
 * A clean stop sets the heartbeat back to the epoch start, so a standby
 * doesn't wait for the liveness timeout behind a lock a paused copy holds.
 *
 * Duties are idempotent where they can run twice for a moment (a takeover and
 * the old holder's last steps): sink writes by `evidenceSeq`, hold events by
 * `eventId`, sweeps by compare-and-set; fenced commits refuse the rest.
 *
 * The timings are fixed (§6.1 "Not configurable"); the options that change
 * them, the heartbeat I/O and the clock are for tests.
 *
 * @since v2.0 (Phase 19)
 */
import { promises as fs, utimesSync, writeFileSync } from 'node:fs';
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

/** How often a holder touches its heartbeat file (§6.1, not configurable). @since v2.0 (Phase 19) */
export const DUTY_HEARTBEAT_MS = 1_000;

/** A heartbeat older than this, with the lock still held, lets another copy take over (§6.1). @since v2.0 (Phase 19) */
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
  /** The file's modification time in ms since the epoch, or null when it doesn't exist. */
  mtimeMs(path: string): Promise<number | null>;
}

const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;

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
  },
  async mtimeMs(path: string): Promise<number | null> {
    try {
      return (await fs.stat(path)).mtimeMs;
    } catch (error: unknown) {
      if (codeOf(error) === 'ENOENT') return null;
      throw error;
    }
  },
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
  /** The epoch record's version for a commit's `expect`, so a lost duty can't commit as holder; null when not held. */
  fence(): Readonly<Record<string, number>> | null;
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
  /** The wall clock the heartbeat files' times are compared with; default `Date.now`. */
  readonly wallNow?: () => number;
  /** Run the heartbeat and retry timers; default true. Tests drive {@link Duties.tick} and {@link Duties.beat}. */
  readonly timers?: boolean;
  readonly heartbeatMs?: number;
  readonly livenessMs?: number;
  readonly retryMs?: number;
  /** The operator log; default `console.error`. */
  readonly log?: (line: string) => void;
}

/**
 * The duties of one copy.
 *
 * @since v2.0 (Phase 19)
 */
export interface Duties {
  /** Add a duty's work (once per name until unregistered); it is tried at once when the duties run. */
  register(name: DutyName, work: DutyWork, options?: { readonly socket?: string }): DutyHandle;
  /** Stop a duty's work and release it, so another copy takes it at its next try. */
  unregister(name: DutyName): Promise<void>;
  /** Whether this copy holds the duty now. */
  held(name: DutyName): boolean;
  /** The first round (every registered duty tried), then the timers. */
  start(): Promise<void>;
  /** One retry round (tests; the timer runs it every retry interval). */
  tick(): Promise<void>;
  /** One heartbeat round (tests; the timer runs it every heartbeat). */
  beat(): Promise<void>;
  /** Give up every duty and never take one again (a higher generation started). */
  resign(): Promise<void>;
  /** A clean stop: every duty's work stopped and released. Idempotent. */
  stop(): Promise<void>;
  /** §8 `duties`. */
  metrics(): Readonly<Record<DutyName, { readonly held: boolean; readonly epoch: number; readonly takeovers: number }>>;
}

interface Slot {
  readonly name: DutyName;
  readonly work: DutyWork;
  readonly socket: string | undefined;
  readonly handle: DutyHandle;
  held: boolean;
  lockHeld: boolean;
  epoch: number;
  version: number;
  takeovers: number;
  /** One operation at a time per duty; a round finding one running skips it. */
  busy: boolean;
  removed: boolean;
  /** What a retry last saw while the lock was busy (F-1): the epoch record's version, the heartbeat's time, and since when. */
  seen: { readonly version: number; readonly beatAt: number | null; readonly since: number } | undefined;
  /** Claiming through the lock (F-1's residual): from the lock until the claim settles, the heartbeat is this copy's. */
  claiming: boolean;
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
  const heartbeatMs = options.heartbeatMs ?? DUTY_HEARTBEAT_MS;
  const livenessMs = options.livenessMs ?? DUTY_LIVENESS_MS;
  const retryMs = options.retryMs ?? DUTY_RETRY_MS;
  const log = options.log ?? ((line: string) => console.error(line));
  const slots = new Map<DutyName, Slot>();
  let started = false;
  let resigned = false;
  let closed = false;
  let retryTimer: ReturnType<typeof setInterval> | undefined;
  let beatTimer: ReturnType<typeof setInterval> | undefined;
  const logged = new Set<string>();

  const logOnce = (line: string): void => {
    if (logged.has(line)) return;
    logged.add(line);
    log(line);
  };

  const tryLock = (slot: Slot): boolean => {
    try {
      return locks.tryExclusive(dutyLockName(slot.name));
    } catch (error: unknown) {
      logOnce(`MCPack: the ${slot.name} duty's lock can't be used: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  };

  const releaseLock = (slot: Slot): void => {
    if (!slot.lockHeld) return;
    slot.lockHeld = false;
    try {
      locks.release(dutyLockName(slot.name));
    } catch {
      // Closed lock files release everything anyway.
    }
  };

  /** Write the heartbeat now, without waiting (F-1's residual). */
  const touch = (slot: Slot, at: number): void => {
    try {
      const pending = hb.touch(heartbeatFile(options.journalDir, slot.name), at);
      if (pending !== undefined) void pending.catch(() => undefined);
    } catch {
      // A missed beat costs at most a takeover, which the epoch makes safe.
    }
  };

  const readRecord = async (slot: Slot): Promise<{ readonly record: DutyRecord | undefined; readonly version: number }> => {
    const found = await store.get<unknown>(dutyKey(slot.name));
    const record = readDutyRecord(found?.value);
    if (record !== undefined && !slot.held) slot.epoch = record.epoch;
    return { record, version: found?.version ?? 0 };
  };

  /** Write the next epoch against `version` and start the work; false when another copy wrote first. */
  const claim = async (slot: Slot, current: DutyRecord | undefined, version: number, takeover = false): Promise<boolean> => {
    const epoch = (current?.epoch ?? 0) + 1;
    // The heartbeat first: a copy looking at it while this one claims sees a live holder.
    touch(slot, wallNow());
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
    // Counted with the epoch, before the work starts (the listener's may wait on a health request).
    if (takeover) slot.takeovers += 1;
    if (resigned || closed || slot.removed) {
      // Stopped while claiming: hand it straight back.
      slot.held = false;
      return true;
    }
    try {
      await slot.work.start(slot.handle);
    } catch (error: unknown) {
      logOnce(`MCPack: the ${slot.name} duty couldn't start: ${error instanceof Error ? error.message : String(error)}`);
    }
    return true;
  };

  /**
   * Stop the work, then release the lock; for a clean stop, set the heartbeat
   * back first. A lost duty is no longer held while its work stops (its fence
   * refuses at once); a duty given up stays held until its work has stopped,
   * so its last steps (the drain's shutdown checkpoint) are the holder's.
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
    if (reason !== 'lost') touch(slot, 0);
    releaseLock(slot);
  };

  /**
   * This copy has just taken the duty's lock: the heartbeat at once, before
   * the catch-up (F-1's residual), so a copy beside it sees a live holder
   * whatever the catch-up and the claim then take; then the next epoch.
   */
  const claimWithLock = async (slot: Slot): Promise<void> => {
    slot.seen = undefined;
    slot.lockHeld = true;
    slot.claiming = true;
    touch(slot, wallNow());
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

  /** One retry for one duty (module comment). */
  const retry = async (slot: Slot): Promise<void> => {
    if (resigned || closed || slot.removed) return;
    if (slot.held) {
      // Duty holders poll: catch up (a higher generation drains this copy), then compare epochs.
      let current: DutyRecord | undefined;
      try {
        await store.catchUp();
        current = (await readRecord(slot)).record;
      } catch {
        // The journal failed: this copy can't hold a duty.
        await giveUp(slot, 'lost');
        return;
      }
      if (current?.epoch !== slot.epoch) {
        await giveUp(slot, 'lost');
        return;
      }
      if (!slot.lockHeld && tryLock(slot)) slot.lockHeld = true;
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
      const file = heartbeatFile(options.journalDir, slot.name);
      const beatAt = await hb.mtimeMs(file);
      const now = wallNow();
      // F-1: remember what this try saw, and since when it has looked the same.
      const before = slot.seen;
      const same = before !== undefined && before.version === version && before.beatAt === beatAt;
      if (!same) slot.seen = { version, beatAt, since: now };
      // No heartbeat at all: a holder writes it in the step that takes the lock, so this is a copy taking it now.
      if (beatAt === null || now - beatAt <= livenessMs) return;
      // Stale, but a copy that took the lock a moment ago looks the same: only a pair that stayed still counts.
      if (!same || now - before.since < 2 * heartbeatMs) return;
      // Busy may have been another copy's own try at that moment (SQLite tells both "busy"): one more try first.
      if (tryLock(slot)) {
        await claimWithLock(slot);
        return;
      }
      // Still busy. A copy that took the lock since has written its heartbeat by now.
      if ((await hb.mtimeMs(file)) !== beatAt) return;
      slot.seen = undefined;
      await claim(slot, record, version, true);
    } catch {
      // An unreadable heartbeat or a failed journal: no takeover.
    }
  };

  const beatOne = async (slot: Slot): Promise<void> => {
    if (!slot.held || resigned || closed) return;
    if (!slot.lockHeld && tryLock(slot)) slot.lockHeld = true;
    try {
      await slot.work.beat?.(slot.handle);
    } catch {
      // The work's own check; it retries at the next beat.
    }
  };

  /** Run `op` on the slot unless an operation is running there. */
  const exclusive = async (slot: Slot, op: (slot: Slot) => Promise<void>): Promise<void> => {
    if (slot.busy) return;
    slot.busy = true;
    try {
      await op(slot);
    } finally {
      slot.busy = false;
    }
  };

  /** Wait for a running operation, then run `op`. */
  const after = async (slot: Slot, op: (slot: Slot) => Promise<void>): Promise<void> => {
    while (slot.busy) await new Promise((resolve) => setTimeout(resolve, 5));
    await exclusive(slot, op);
  };

  const tick = async (): Promise<void> => {
    await Promise.all([...slots.values()].map((slot) => exclusive(slot, retry)));
  };

  const beat = async (): Promise<void> => {
    // Every heartbeat first, whatever runs on the slot (F-1's residual): a catch-up or a work's start never holds one back.
    if (!resigned && !closed) {
      const at = wallNow();
      for (const slot of slots.values()) if (slot.held || slot.claiming) touch(slot, at);
    }
    await Promise.all([...slots.values()].map((slot) => exclusive(slot, beatOne)));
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
      const slot: Slot = {
        name,
        work,
        socket: registerOptions.socket,
        handle: undefined as unknown as DutyHandle,
        held: false,
        lockHeld: false,
        epoch: 0,
        version: 0,
        takeovers: 0,
        busy: false,
        removed: false,
        seen: undefined,
        claiming: false,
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
        fence: () => (slot.held ? Object.freeze({ [dutyKey(name)]: slot.version }) : null),
      });
      slots.set(name, slot);
      if (started && !resigned && !closed) void exclusive(slot, retry);
      return slot.handle;
    },
    async unregister(name) {
      const slot = slots.get(name);
      if (slot === undefined) return;
      slot.removed = true;
      slots.delete(name);
      await after(slot, (s) => giveUp(s, 'stopped'));
    },
    held: (name) => slots.get(name)?.held === true,
    async start() {
      if (started || closed) return;
      started = true;
      await tick();
      if (options.timers === false || closed) return;
      retryTimer = setInterval(() => void tick(), retryMs);
      retryTimer.unref();
      beatTimer = setInterval(() => void beat(), heartbeatMs);
      beatTimer.unref();
    },
    tick,
    beat,
    async resign() {
      if (resigned || closed) return;
      resigned = true;
      stopTimers();
      await Promise.all([...slots.values()].map((slot) => after(slot, (s) => giveUp(s, 'resigned'))));
    },
    async stop() {
      if (closed) return;
      closed = true;
      stopTimers();
      await Promise.all([...slots.values()].map((slot) => after(slot, (s) => giveUp(s, 'stopped'))));
    },
    metrics() {
      const out = {} as Record<DutyName, { readonly held: boolean; readonly epoch: number; readonly takeovers: number }>;
      for (const name of DUTY_NAMES) {
        const slot = slots.get(name);
        out[name] = Object.freeze({ held: slot?.held === true, epoch: slot?.epoch ?? 0, takeovers: slot?.takeovers ?? 0 });
      }
      return Object.freeze(out);
    },
  };
}
