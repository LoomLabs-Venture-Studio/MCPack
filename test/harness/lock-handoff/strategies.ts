/**
 * T-M9 (plan 19-01): the write lock and the four ways a copy waits for it
 * (19-TM9-lock-handoff.md §3).
 *
 * Every variant of (i) takes ADR-001 §4.3's OS advisory lock through
 * `node:sqlite`:
 * - an exclusive transaction (`BEGIN EXCLUSIVE`) on `locks/write.lock`, a
 *   one-row database in rollback-journal mode, released with `COMMIT`;
 * - exactly one connection per copy (RT-17), with `busy_timeout = 0`, so a
 *   busy lock fails at once and the wait happens in JavaScript (D-19-02).
 *   SQLite's busy handler would sleep on the event loop's thread.
 * A failed attempt leaves no lock behind (the self-check confirms it), so
 * the connection stays open between attempts.
 *
 * - I-poll: `setTimeout` backoff of 0, 1, 2, 2, … ms plus 0 or 1 ms of jitter.
 * - I-spin: `setImmediate` retries until the wait reaches the session's
 *   fsync_p50, then I-poll's schedule.
 * - I-bell: I-poll, plus a doorbell file outside `locks/` that a releasing
 *   copy writes (never fsynced) and every copy watches with `fs.watch`.
 * - I-worker: a worker thread owns the connection and retries with
 *   50–100 µs `Atomics.wait` sleeps; the main thread waits with
 *   `Atomics.waitAsync`, so its event loop never blocks.
 * Plus the baseline's absent lock (B) and variant II's lifetime lock.
 *
 * TM9-4: no strategy sets a non-zero `busy_timeout`, and none awaits
 * anything once it holds the lock (`acquire` resolves right after
 * `BEGIN EXCLUSIVE` succeeds; `release` is synchronous).
 *
 * @since v2.0 (Phase 19, plan 19-01)
 */

import { closeSync, openSync, watch, writeSync } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import type { BatchLock } from './writer.js';

export const STRATEGIES = ['I-poll', 'I-spin', 'I-bell', 'I-worker'] as const;
export type StrategyId = (typeof STRATEGIES)[number];

export interface LockStrategy extends BatchLock {
  readonly id: StrategyId | 'none' | 'lifetime';
  /** `PRAGMA busy_timeout` on the strategy's own connection, or null when it has none (B). */
  busyTimeoutMs(): number | null;
  close(): Promise<void>;
}

/** I-poll's base delays (ms); the last repeats. */
export const POLL_STEPS_MS = [0, 1, 2] as const;

/**
 * The delay before retry k (0-based): POLL_STEPS_MS[min(k, 2)] plus 0 or
 * 1 ms of jitter. Node raises delays below 1 ms to 1 ms and truncates
 * fractions, so finer jitter would do nothing.
 */
export function pollDelayMs(k: number, random: () => number = Math.random): number {
  return POLL_STEPS_MS[Math.min(k, POLL_STEPS_MS.length - 1)]! + (random() < 0.5 ? 0 : 1);
}

/** I-worker's sleep between attempts, in µs. */
export const WORKER_SLEEP_US = { min: 50, max: 100 } as const;

/**
 * Creates a lock database: rollback-journal mode and a one-row table
 * (RT-17). The orchestrator runs this before a run's copies start, and
 * closes its connection; no copy creates the file.
 */
export function initLockDatabase(path: string): void {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA journal_mode = DELETE');
    db.exec('CREATE TABLE IF NOT EXISTS lock (id INTEGER PRIMARY KEY CHECK (id = 1))');
    db.exec('INSERT OR IGNORE INTO lock (id) VALUES (1)');
  } finally {
    db.close();
  }
}

/** Whether a `node:sqlite` error is SQLITE_BUSY (5) or SQLITE_LOCKED (6). */
export function isBusy(err: unknown): boolean {
  const e = err as { errcode?: unknown } | null;
  return typeof e === 'object' && e !== null && (e.errcode === 5 || e.errcode === 6);
}

/** The one connection a copy opens to a lock file, with `busy_timeout = 0`. */
export function openLockConnection(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout = 0');
  return db;
}

function busyTimeoutOf(db: DatabaseSync): number {
  return (db.prepare('PRAGMA busy_timeout').get() as { timeout: number }).timeout;
}

/** One non-blocking attempt: true if this connection now holds the exclusive lock. */
function tryBegin(db: DatabaseSync): boolean {
  try {
    db.exec('BEGIN EXCLUSIVE');
    return true;
  } catch (err) {
    if (isBusy(err)) return false;
    throw err;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const immediate = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export interface StrategyOptions {
  readonly lockPath: string;
  /** I-bell's doorbell file (created by the orchestrator, outside `locks/`). */
  readonly bellPath?: string;
  /** I-spin's spin budget: the session's fsync_p50, in ns. */
  readonly spinNs?: bigint;
  readonly random?: () => number;
}

/** B: no lock database is opened at all. */
export function noLock(): LockStrategy {
  return {
    id: 'none',
    acquire: () => Promise.resolve(1),
    release: () => undefined,
    busyTimeoutMs: () => null,
    close: () => Promise.resolve(),
  };
}

/**
 * Variant II's gate: takes the write lock once and keeps it for the
 * process's lifetime. `acquire` and `release` per batch are no-ops.
 */
export async function lifetimeLock(lockPath: string, deadlineMs = 10_000): Promise<LockStrategy> {
  const db = openLockConnection(lockPath);
  const until = Date.now() + deadlineMs;
  for (let k = 0; !tryBegin(db); k++) {
    if (Date.now() > until) {
      db.close();
      throw new Error('lifetime lock: another process holds the write lock');
    }
    await sleep(pollDelayMs(k));
  }
  return {
    id: 'lifetime',
    acquire: () => Promise.resolve(1),
    release: () => undefined,
    busyTimeoutMs: () => busyTimeoutOf(db),
    close: async () => {
      db.exec('COMMIT');
      db.close();
    },
  };
}

class PollLock implements LockStrategy {
  readonly id: 'I-poll' | 'I-spin' = 'I-poll';
  protected readonly db: DatabaseSync;

  constructor(
    lockPath: string,
    protected readonly random: () => number,
  ) {
    this.db = openLockConnection(lockPath);
  }

  async acquire(): Promise<number> {
    let attempts = 1;
    if (tryBegin(this.db)) return attempts;
    return this.poll(attempts);
  }

  protected async poll(attempts: number): Promise<number> {
    for (let k = 0; ; k++) {
      await sleep(pollDelayMs(k, this.random));
      attempts++;
      if (tryBegin(this.db)) return attempts;
    }
  }

  release(): void {
    this.db.exec('COMMIT');
  }

  busyTimeoutMs(): number {
    return busyTimeoutOf(this.db);
  }

  close(): Promise<void> {
    if (this.db.isTransaction) this.db.exec('COMMIT');
    this.db.close();
    return Promise.resolve();
  }
}

class SpinLock extends PollLock {
  override readonly id = 'I-spin';

  constructor(
    lockPath: string,
    random: () => number,
    private readonly spinNs: bigint,
  ) {
    super(lockPath, random);
  }

  override async acquire(): Promise<number> {
    const start = process.hrtime.bigint();
    let attempts = 1;
    if (tryBegin(this.db)) return attempts;
    while (process.hrtime.bigint() - start < this.spinNs) {
      await immediate();
      attempts++;
      if (tryBegin(this.db)) return attempts;
    }
    return this.poll(attempts);
  }
}

const ONE_BYTE = Buffer.from([1]);

class BellLock implements LockStrategy {
  readonly id = 'I-bell';
  private readonly db: DatabaseSync;
  private readonly bellFd: number;
  private readonly watcher: FSWatcher;
  private onBell: (() => void) | null = null;

  constructor(
    lockPath: string,
    bellPath: string,
    private readonly random: () => number,
  ) {
    this.db = openLockConnection(lockPath);
    this.bellFd = openSync(bellPath, 'r+');
    this.watcher = watch(bellPath, () => this.onBell?.());
  }

  acquire(): Promise<number> {
    let attempts = 1;
    if (tryBegin(this.db)) return Promise.resolve(attempts);
    return new Promise<number>((resolve, reject) => {
      let k = 0;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let done = false;
      const attempt = (): void => {
        if (done) return;
        attempts++;
        try {
          if (!tryBegin(this.db)) return;
        } catch (err) {
          done = true;
          reject(err as Error);
          return;
        }
        done = true;
        if (timer) clearTimeout(timer);
        this.onBell = null;
        resolve(attempts);
      };
      const arm = (): void => {
        timer = setTimeout(() => {
          attempt();
          if (!done) arm();
        }, pollDelayMs(k++, this.random));
      };
      this.onBell = attempt;
      arm();
    });
  }

  release(): void {
    this.db.exec('COMMIT');
    writeSync(this.bellFd, ONE_BYTE, 0, 1, 0);
  }

  busyTimeoutMs(): number {
    return busyTimeoutOf(this.db);
  }

  close(): Promise<void> {
    this.watcher.close();
    closeSync(this.bellFd);
    if (this.db.isTransaction) this.db.exec('COMMIT');
    this.db.close();
    return Promise.resolve();
  }
}

// I-worker's shared-memory protocol: slots of one Int32Array.
const REQ = 0;
const STATE = 1;
const ATTEMPTS = 2;
const BUSY_TIMEOUT = 3;
const REQ_NONE = 0;
const REQ_ACQUIRE = 1;
const REQ_RELEASE = 2;
const REQ_CLOSE = 3;
const STATE_FREE = 0;
const STATE_HELD = 1;
const STATE_ERROR = 2;

/**
 * The worker, as CommonJS source evaluated with `eval: true`, so it needs
 * no TypeScript loader. It owns the copy's one lock connection.
 */
const WORKER_SOURCE = `
'use strict';
const { workerData, parentPort } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const c = new Int32Array(workerData.sab);
const [REQ, STATE, ATTEMPTS, BUSY_TIMEOUT] = [${REQ}, ${STATE}, ${ATTEMPTS}, ${BUSY_TIMEOUT}];
const [NONE, ACQUIRE, RELEASE, CLOSE] = [${REQ_NONE}, ${REQ_ACQUIRE}, ${REQ_RELEASE}, ${REQ_CLOSE}];
const [FREE, HELD, ERROR] = [${STATE_FREE}, ${STATE_HELD}, ${STATE_ERROR}];
const busy = (e) => e !== null && typeof e === 'object' && (e.errcode === 5 || e.errcode === 6);
const fail = (e) => {
  parentPort.postMessage({ error: String((e && e.message) || e) });
  Atomics.store(c, STATE, ERROR);
  Atomics.notify(c, STATE);
};
(function main() {
  let db;
  try {
    db = new DatabaseSync(workerData.path);
    db.exec('PRAGMA busy_timeout = 0');
    Atomics.store(c, BUSY_TIMEOUT, db.prepare('PRAGMA busy_timeout').get().timeout);
  } catch (e) { fail(e); return; }
  parentPort.postMessage({ ready: true });
  for (;;) {
    let req;
    while ((req = Atomics.load(c, REQ)) === NONE) Atomics.wait(c, REQ, NONE);
    if (req === CLOSE) break;
    if (req === ACQUIRE) {
      let attempts = 0;
      for (;;) {
        attempts++;
        try { db.exec('BEGIN EXCLUSIVE'); break; } catch (e) { if (!busy(e)) { fail(e); return; } }
        if (Atomics.load(c, REQ) === CLOSE) { db.close(); return; }
        const us = ${WORKER_SLEEP_US.min} + Math.random() * ${WORKER_SLEEP_US.max - WORKER_SLEEP_US.min};
        Atomics.wait(c, REQ, ACQUIRE, us / 1000);
      }
      Atomics.store(c, ATTEMPTS, attempts);
      Atomics.store(c, REQ, NONE);
      Atomics.store(c, STATE, HELD);
      Atomics.notify(c, STATE);
    } else if (req === RELEASE) {
      try { db.exec('COMMIT'); } catch (e) { fail(e); return; }
      Atomics.store(c, REQ, NONE);
      Atomics.store(c, STATE, FREE);
      Atomics.notify(c, STATE);
    }
  }
  if (db.isTransaction) db.exec('COMMIT');
  db.close();
})();
`;

type WaitAsync = (
  array: Int32Array,
  index: number,
  value: number,
) => { async: false; value: 'not-equal' | 'timed-out' } | { async: true; value: Promise<'ok' | 'timed-out'> };
/** `Atomics.waitAsync` (ES2024; Node ≥ 16), which the ES2022 lib does not type. */
const waitAsync = (Atomics as unknown as { waitAsync: WaitAsync }).waitAsync;

class WorkerLock implements LockStrategy {
  readonly id = 'I-worker';
  private readonly ctrl: Int32Array;
  private error: string | null = null;

  private constructor(
    private readonly worker: Worker,
    sab: SharedArrayBuffer,
  ) {
    this.ctrl = new Int32Array(sab);
    worker.on('message', (m: { error?: string }) => {
      if (m.error) this.error = m.error;
    });
  }

  static async create(lockPath: string): Promise<WorkerLock> {
    const sab = new SharedArrayBuffer(4 * Int32Array.BYTES_PER_ELEMENT);
    const worker = new Worker(WORKER_SOURCE, { eval: true, workerData: { sab, path: lockPath } });
    worker.unref();
    await new Promise<void>((resolve, reject) => {
      worker.once('message', (m: { ready?: boolean; error?: string }) => (m.ready ? resolve() : reject(new Error(`I-worker: ${m.error}`))));
      worker.once('error', reject);
    });
    return new WorkerLock(worker, sab);
  }

  /** Resolves once STATE satisfies `ok`; throws if the worker failed. */
  private async waitState(ok: (state: number) => boolean): Promise<void> {
    for (;;) {
      const s = Atomics.load(this.ctrl, STATE);
      if (s === STATE_ERROR) throw new Error(`I-worker: ${this.error ?? 'the lock worker failed'}`);
      if (ok(s)) return;
      const r = waitAsync(this.ctrl, STATE, s);
      if (r.async) await r.value;
    }
  }

  async acquire(): Promise<number> {
    // A release request may still be in the worker's hands; never overwrite it.
    await this.waitState((s) => s === STATE_FREE && Atomics.load(this.ctrl, REQ) === REQ_NONE);
    Atomics.store(this.ctrl, REQ, REQ_ACQUIRE);
    Atomics.notify(this.ctrl, REQ);
    await this.waitState((s) => s === STATE_HELD);
    return Atomics.load(this.ctrl, ATTEMPTS);
  }

  release(): void {
    Atomics.store(this.ctrl, REQ, REQ_RELEASE);
    Atomics.notify(this.ctrl, REQ);
  }

  busyTimeoutMs(): number {
    return Atomics.load(this.ctrl, BUSY_TIMEOUT);
  }

  async close(): Promise<void> {
    if (Atomics.load(this.ctrl, STATE) === STATE_HELD) {
      this.release();
      await this.waitState((s) => s !== STATE_HELD).catch(() => undefined);
    }
    const exited = new Promise<void>((resolve) => this.worker.once('exit', () => resolve()));
    Atomics.store(this.ctrl, REQ, REQ_CLOSE);
    Atomics.notify(this.ctrl, REQ);
    await exited;
  }
}

/** Creates one copy's strategy of (i). */
export async function createStrategy(id: StrategyId, opts: StrategyOptions): Promise<LockStrategy> {
  const random = opts.random ?? Math.random;
  switch (id) {
    case 'I-poll':
      return new PollLock(opts.lockPath, random);
    case 'I-spin':
      if (opts.spinNs === undefined) throw new Error('I-spin needs the session fsync_p50 (spinNs)');
      return new SpinLock(opts.lockPath, random, opts.spinNs);
    case 'I-bell':
      if (opts.bellPath === undefined) throw new Error('I-bell needs a doorbell file (bellPath)');
      return new BellLock(opts.lockPath, opts.bellPath, random);
    case 'I-worker':
      return WorkerLock.create(opts.lockPath);
  }
}
