/**
 * How a copy waits for the journal's OS locks (ADR-001 §4.3, §4.7 items 1 and
 * 11; D-19-01, D-19-02, D-19-45; T-M9; plans 19-01, 19-08).
 *
 * `node:sqlite` can't block until a lock is free: every lock attempt is a
 * try-lock (`busy_timeout = 0`, D-19-02), so a copy waits in JavaScript. How
 * it waits for the **write lock** is the strategy T-M9 chose, and only this
 * module depends on that choice: **I-worker** (D-19-45, board Q10 option
 * (1); `19-TM9-lock-handoff.md` §3), exactly as 19-01's harness built it.
 * - A worker thread owns the copy's one connection to the write lock file
 *   (red team RT-17 rule 1: the lock module hands the file over,
 *   {@link JournalLocks.handOver}, and doesn't open it while the worker
 *   lives; the worker's exit hands it back, {@link JournalLocks.handBack},
 *   so a store opened again after a refused open starts its own worker,
 *   never two at once; 21A-fix1). It tries
 *   `BEGIN EXCLUSIVE`; on `SQLITE_BUSY` it sleeps 50–100 µs with
 *   `Atomics.wait` and tries again, so a waiting copy notices a release
 *   within about 100 µs, below Node's 1 ms timer floor.
 * - The main thread asks through shared memory and waits with
 *   `Atomics.waitAsync`, so its event loop never blocks. Releasing is a
 *   request the worker carries out (`COMMIT`); a later acquisition waits for
 *   it, never overwriting it.
 * - Beyond the harness, for {@link WriteLock}: an acquisition can be
 *   abandoned (a signal, a deadline, close), and gives the lock back if the
 *   worker took it meanwhile; in its first exclusive transaction (when no
 *   read can be busy) the worker refuses a lock file in WAL mode and makes
 *   its one-row table (RT-17 rule 2); a worker error fails every later
 *   acquisition; the worker is referenced while an acquisition or close
 *   waits on it, so a copy waiting at startup doesn't exit.
 * - The worker ends, and its lock with it, before a write in flight does when
 *   the process exits: {@link guardExit} ends a process that holds the lock by
 *   `SIGKILL` (`locks.ts`, "The process's end").
 *
 * An injected {@link LockProvider} (in-process tests, D-19-35) can't be handed
 * to a worker: {@link inProcessWriteLock} polls it on the event loop instead.
 *
 * **Fairness** (plan 19-08 Task 1). A strategy reports
 * {@link WriteLock.contended}: whether its last acquisition met a busy try,
 * so another copy is active. A contended copy that wants the lock again right
 * after releasing it first yields {@link WriteLock.handoffWindowMs} (for
 * I-worker, two of the worker's longest sleeps), so a waiting copy takes it
 * first. The writer applies the yield ({@link yieldHandoff}).
 *
 * {@link waitForLock} is startup's wait for any other try-lock (the shared
 * presence lock), with a deadline.
 *
 * @since v2.0 (Phase 19)
 */
import { Worker } from 'node:worker_threads';
import { guardExit } from './locks.js';
import type { JournalLocks, LockProvider } from './locks.js';

/**
 * The journal's write lock as one copy takes it (module comment).
 *
 * @since v2.0 (Phase 19)
 */
export interface WriteLock {
  /** The strategy's name (`'I-worker'`, or `'in-process'` for an injected provider). */
  readonly strategy: string;
  /**
   * Takes the write lock, waiting the strategy's way. Resolves `true` once
   * this process holds it; `false` when `signal` aborted, `timeoutMs` passed
   * or the lock was closed first, holding nothing. Rejects when the lock
   * can't be used at all (the worker failed).
   */
  acquire(options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number }): Promise<boolean>;
  /** Releases the lock (synchronous: the writer awaits nothing after `fsync`). Does nothing when it isn't held. */
  release(): void;
  /** Whether this process holds the lock. */
  readonly held: boolean;
  /** The fairness signal: the last acquisition met a busy try (another copy is active). */
  readonly contended: boolean;
  /** How long a contended copy yields after a release before trying again, in ms (may be below 1). */
  readonly handoffWindowMs: number;
  /** Releases the lock if held and stops the strategy (the worker exits). Idempotent. */
  close(): Promise<void>;
}

/** @since v2.0 (Phase 19) */
export interface WriteLockOptions {
  /** The try-locks: the real lock files (handed over to the worker), or an injected provider. */
  readonly locks: LockProvider;
  /** The journal directory. */
  readonly dir: string;
  /** A millisecond clock for deadlines; default `performance.now`. */
  readonly timer?: () => number;
  /**
   * Test seam, internal: the I-worker posts no error message for a failure once it is ready, as when the main
   * thread sees the failed state before the message arrives. Default false.
   */
  readonly withholdErrorMessagesForTests?: boolean;
}

/** I-worker's sleep between attempts, in µs (19-TM9 §3). @since v2.0 (Phase 19) */
export const WORKER_SLEEP_US = Object.freeze({ min: 50, max: 100 });

/** The in-process strategy's retry interval, in ms. */
const IN_PROCESS_RETRY_MS = 1;

/** How often a waiting main thread looks at its abort signal and deadline, in ms. */
const WAIT_SLICE_MS = 20;

/** The most bytes of a failed worker's reason kept in shared memory (UTF-8; longer reasons are cut). */
const REASON_BYTES = 1024;

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// The worker's shared-memory protocol (19-01's, plus CANCEL): slots of one Int32Array.
const REQ = 0;
const STATE = 1;
const ATTEMPTS = 2;
const REQ_NONE = 0;
const REQ_ACQUIRE = 1;
const REQ_RELEASE = 2;
const REQ_CLOSE = 3;
const REQ_CANCEL = 4;
const STATE_FREE = 0;
const STATE_HELD = 1;
const STATE_ERROR = 2;

/**
 * The worker, as CommonJS source evaluated with `eval: true`, so it needs no
 * loader. It owns the copy's one connection to the write lock file.
 */
const WORKER_SOURCE = `
'use strict';
const { workerData, parentPort } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const c = new Int32Array(workerData.sab);
const reasonLength = new Int32Array(workerData.reason, 0, 1);
const reasonText = new Uint8Array(workerData.reason, 4);
const [REQ, STATE, ATTEMPTS] = [${REQ}, ${STATE}, ${ATTEMPTS}];
const [NONE, ACQUIRE, RELEASE, CLOSE, CANCEL] = [${REQ_NONE}, ${REQ_ACQUIRE}, ${REQ_RELEASE}, ${REQ_CLOSE}, ${REQ_CANCEL}];
const [FREE, HELD, ERROR] = [${STATE_FREE}, ${STATE_HELD}, ${STATE_ERROR}];
const busy = (e) => e !== null && typeof e === 'object' && typeof e.errcode === 'number' && (e.errcode & 0xff) === 5;
let ready = false;
const fail = (e) => {
  const text = String((e && e.message) || e);
  // The reason goes into shared memory before the state: the main thread can name it as soon as it sees ERROR,
  // while this message reaches it later, on its event loop.
  const bytes = new TextEncoder().encode(text).subarray(0, reasonText.length);
  reasonText.set(bytes);
  Atomics.store(reasonLength, 0, bytes.length);
  if (!ready || !workerData.withholdErrors) parentPort.postMessage({ error: text });
  Atomics.store(c, STATE, ERROR);
  Atomics.notify(c, STATE);
};
// Clears the request just handled; never a CLOSE the main thread wrote meanwhile (the loop top sees it).
const settle = (state) => {
  for (;;) {
    const req = Atomics.load(c, REQ);
    if (req === CLOSE || req === NONE || Atomics.compareExchange(c, REQ, req, NONE) === req) break;
  }
  Atomics.store(c, STATE, state);
  Atomics.notify(c, STATE);
  Atomics.notify(c, REQ);
};
(function main() {
  let db;
  try {
    db = new DatabaseSync(workerData.path);
    db.exec('PRAGMA busy_timeout = 0');
  } catch (e) { fail(e); return; }
  parentPort.postMessage({ ready: true });
  ready = true;
  let prepared = false;
  for (;;) {
    let req;
    while ((req = Atomics.load(c, REQ)) === NONE) Atomics.wait(c, REQ, NONE);
    if (req === CLOSE) break;
    if (req === CANCEL) { settle(FREE); continue; }
    if (req === ACQUIRE) {
      let attempts = 0;
      let got = false;
      for (;;) {
        attempts++;
        try { db.exec('BEGIN EXCLUSIVE'); got = true; break; } catch (e) { if (!busy(e)) { fail(e); return; } }
        // Published after each busy try, for the test seam (busyTriesForTests); the total is stored at the end.
        Atomics.store(c, ATTEMPTS, attempts);
        const now = Atomics.load(c, REQ);
        if (now === CLOSE) { db.close(); return; }
        if (now === CANCEL) break;
        const us = ${WORKER_SLEEP_US.min} + Math.random() * ${WORKER_SLEEP_US.max - WORKER_SLEEP_US.min};
        Atomics.wait(c, REQ, ACQUIRE, us / 1000);
      }
      if (got && !prepared) {
        // Holding the lock, so these reads can't be busy: a lock file in WAL mode is refused (its locks work
        // differently), and the one-row table is made once, inside the exclusive transaction (RT-17 rule 2).
        try {
          if (db.prepare('PRAGMA journal_mode').get().journal_mode === 'wal') throw new Error('it is in WAL mode, whose locks work differently');
          db.exec("CREATE TABLE IF NOT EXISTS lock (id INTEGER PRIMARY KEY CHECK (id = 1), v INTEGER NOT NULL); INSERT OR IGNORE INTO lock (id, v) VALUES (1, 0);");
          prepared = true;
        } catch (e) { try { db.exec('ROLLBACK'); } catch {} fail(e); return; }
      }
      Atomics.store(c, ATTEMPTS, attempts);
      settle(got ? HELD : FREE);
    } else if (req === RELEASE) {
      try { db.exec('COMMIT'); } catch (e) { fail(e); return; }
      settle(FREE);
    }
  }
  try { db.exec('ROLLBACK'); } catch {}
  db.close();
})();
`;

type WaitAsync = (
  array: Int32Array,
  index: number,
  value: number,
  timeout?: number,
) => { async: false; value: 'not-equal' | 'timed-out' } | { async: true; value: Promise<'ok' | 'timed-out'> };
/** `Atomics.waitAsync` (ES2024; Node ≥ 16), which the ES2022 lib does not type. */
const waitAsync = (Atomics as unknown as { waitAsync: WaitAsync }).waitAsync;

/** I-worker (module comment). */
class WorkerWriteLock implements WriteLock {
  readonly strategy = 'I-worker';
  readonly handoffWindowMs = (2 * WORKER_SLEEP_US.max) / 1000;
  readonly #ctrl: Int32Array;
  readonly #worker: Worker;
  readonly #ready: Promise<void>;
  readonly #exited: Promise<void>;
  readonly #timer: () => number;
  /** A failed worker's reason, written before it sets the failed state (19-08 fix): its length, then its UTF-8. */
  readonly #reasonLength: Int32Array;
  readonly #reasonText: Uint8Array;
  #error: string | null = null;
  #closed = false;
  #closing: Promise<void> | null = null;
  #contended = false;
  /** Acquisitions waiting: while any does, the worker keeps the event loop alive (Atomics.waitAsync doesn't). */
  #waiting = 0;
  /**
   * From the acquisition that answered `true` to the release this thread asked for: the time in which it may write. Unlike
   * {@link held}, it doesn't change while the worker carries out a release.
   */
  #writing = false;

  /** `handBack` runs once the worker's thread has exited (its connection closed with it), before `close()` resolves. */
  constructor(file: string, timer: () => number, withholdErrors: boolean, handBack: () => void) {
    const sab = new SharedArrayBuffer(4 * Int32Array.BYTES_PER_ELEMENT);
    this.#ctrl = new Int32Array(sab);
    const reason = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT + REASON_BYTES);
    this.#reasonLength = new Int32Array(reason, 0, 1);
    this.#reasonText = new Uint8Array(reason, Int32Array.BYTES_PER_ELEMENT);
    this.#timer = timer;
    this.#worker = new Worker(WORKER_SOURCE, { eval: true, workerData: { sab, reason, path: file, withholdErrors } });
    this.#worker.unref();
    this.#ready = new Promise<void>((resolve, reject) => {
      this.#worker.once('message', (m: { ready?: boolean; error?: string }) =>
        m.ready === true ? resolve() : reject(new Error(`MCPack: the journal's write lock can't be used: ${m.error}.`)),
      );
      this.#worker.once('error', reject);
    });
    this.#ready.catch(() => undefined);
    this.#worker.on('message', (m: { error?: string }) => {
      if (m.error !== undefined) this.#error = m.error;
    });
    this.#worker.on('error', (error: Error) => {
      this.#error ??= error.message;
    });
    const unguard = guardExit(() => this.#writing);
    this.#exited = new Promise<void>((resolve) => {
      this.#worker.once('exit', () => {
        unguard();
        this.#error ??= 'its worker thread exited';
        // The thread is gone and its connection with it (any exit: close, a failure): the file has no opener in this
        // process, so a later worker may take it (21A-fix1).
        handBack();
        resolve();
      });
    });
  }

  get held(): boolean {
    return Atomics.load(this.#ctrl, STATE) === STATE_HELD && Atomics.load(this.#ctrl, REQ) !== REQ_RELEASE;
  }

  /** Test seam ({@link busyTriesForTests}): the tries of the acquisition the worker has in hand, else 0. */
  static busyTries(lock: WorkerWriteLock): number {
    return Atomics.load(lock.#ctrl, REQ) === REQ_ACQUIRE ? Atomics.load(lock.#ctrl, ATTEMPTS) : 0;
  }

  get contended(): boolean {
    return this.#contended;
  }

  /**
   * The reason a failed worker wrote before it set the failed state, or null. Its message carries the same
   * text but can reach this thread after the state does; the reason in shared memory never can.
   */
  #reason(): string | null {
    const length = Atomics.load(this.#reasonLength, 0);
    // A copy: TextDecoder refuses a view of shared memory.
    return length === 0 ? null : new TextDecoder().decode(this.#reasonText.slice(0, length));
  }

  /** Waits until `ok(state, request)`; false once `stop()` says so; throws once the worker failed. */
  async #until(ok: (state: number, req: number) => boolean, stop: () => boolean): Promise<boolean> {
    for (;;) {
      const state = Atomics.load(this.#ctrl, STATE);
      if (state === STATE_ERROR || (this.#error !== null && !this.#closed)) {
        throw new Error(`MCPack: the journal's write lock can't be used: ${this.#reason() ?? this.#error ?? 'its worker failed'}.`);
      }
      if (ok(state, Atomics.load(this.#ctrl, REQ))) return true;
      if (stop()) return false;
      const wait = waitAsync(this.#ctrl, STATE, state, WAIT_SLICE_MS);
      if (wait.async) await wait.value;
    }
  }

  async acquire(options: { readonly signal?: AbortSignal; readonly timeoutMs?: number } = {}): Promise<boolean> {
    if (this.#closed) return false;
    // A copy waiting for the lock with nothing else to do (startup, before serving) must not exit.
    if ((this.#waiting += 1) === 1) this.#worker.ref();
    try {
      return await this.#acquire(options);
    } finally {
      if ((this.#waiting -= 1) === 0) this.#worker.unref();
    }
  }

  async #acquire(options: { readonly signal?: AbortSignal; readonly timeoutMs?: number }): Promise<boolean> {
    await this.#ready;
    const deadline = options.timeoutMs === undefined ? Number.POSITIVE_INFINITY : this.#timer() + options.timeoutMs;
    const stop = (): boolean => this.#closed || options.signal?.aborted === true || this.#timer() >= deadline;
    // A release may still be in the worker's hands; never overwrite it.
    if (!(await this.#until((s, r) => s === STATE_FREE && r === REQ_NONE, stop))) return false;
    // This acquisition's tries count from 0 (the worker stores them; `contended` reads the total).
    Atomics.store(this.#ctrl, ATTEMPTS, 0);
    Atomics.store(this.#ctrl, REQ, REQ_ACQUIRE);
    Atomics.notify(this.#ctrl, REQ);
    if (await this.#until((s) => s === STATE_HELD, stop)) {
      this.#contended = Atomics.load(this.#ctrl, ATTEMPTS) > 1;
      this.#writing = true;
      return true;
    }
    // Abandoned: stop the worker trying; if it took the lock meanwhile, give it back.
    if (this.#closed) return false;
    Atomics.compareExchange(this.#ctrl, REQ, REQ_ACQUIRE, REQ_CANCEL);
    Atomics.notify(this.#ctrl, REQ);
    await this.#until((_s, r) => r === REQ_NONE, () => this.#closed);
    this.release();
    return false;
  }

  release(): void {
    this.#writing = false;
    if (Atomics.load(this.#ctrl, STATE) !== STATE_HELD || Atomics.load(this.#ctrl, REQ) !== REQ_NONE) return;
    Atomics.store(this.#ctrl, REQ, REQ_RELEASE);
    Atomics.notify(this.#ctrl, REQ);
  }

  close(): Promise<void> {
    this.#closing ??= (async () => {
      this.#closed = true;
      // Waited for, so referenced: an unreferenced worker lets the process exit before it does.
      this.#worker.ref();
      // The worker rolls back (releasing the lock if held), closes its connection and exits.
      Atomics.store(this.#ctrl, REQ, REQ_CLOSE);
      Atomics.notify(this.#ctrl, REQ);
      await this.#exited;
    })();
    return this.#closing;
  }
}

/**
 * The write lock polled on the event loop through an injected
 * {@link LockProvider} (in-process tests, D-19-35): one try a millisecond.
 *
 * @since v2.0 (Phase 19)
 */
export function inProcessWriteLock(locks: LockProvider, timer: () => number = () => performance.now()): WriteLock {
  let contended = false;
  let closed = false;
  return {
    strategy: 'in-process',
    async acquire(opts = {}) {
      if (closed) return false;
      const deadline = opts.timeoutMs === undefined ? Number.POSITIVE_INFINITY : timer() + opts.timeoutMs;
      let busy = false;
      for (;;) {
        if (opts.signal?.aborted === true || closed) return false;
        if (locks.tryExclusive('write')) {
          contended = busy;
          return true;
        }
        busy = true;
        contended = true;
        if (timer() >= deadline) return false;
        await delay(IN_PROCESS_RETRY_MS);
      }
    },
    release() {
      locks.release('write');
    },
    get held() {
      return locks.held('write') === 'exclusive';
    },
    get contended() {
      return contended;
    },
    handoffWindowMs: IN_PROCESS_RETRY_MS + 1,
    async close() {
      if (closed) return;
      closed = true;
      locks.release('write');
    },
  };
}

/**
 * The copy's write lock (module comment): I-worker over the real lock files,
 * which hand the write lock file to the worker until its thread exits; the
 * in-process strategy over an injected provider.
 *
 * @since v2.0 (Phase 19)
 */
export function createWriteLock(options: WriteLockOptions): WriteLock {
  const timer = options.timer ?? (() => performance.now());
  if (typeof (options.locks as Partial<JournalLocks>).handOver !== 'function') return inProcessWriteLock(options.locks, timer);
  const locks = options.locks as JournalLocks;
  return new WorkerWriteLock(locks.handOver('write'), timer, options.withholdErrorMessagesForTests === true, () => locks.handBack('write'));
}

/**
 * Test seam, internal: not exported by the package, and nothing in MCPack
 * calls it. For an I-worker lock, the tries the worker has made for the
 * acquisition in progress, as it publishes them after each try that met a
 * busy lock (and once at the end); 0 while none is in progress. `undefined`
 * for any other lock. A test waits for 1 to know the worker tried while
 * another process held the lock, without sleeping.
 *
 * @internal
 * @since v2.0 (Phase 19)
 */
export function busyTriesForTests(lock: WriteLock): number | undefined {
  return lock instanceof WorkerWriteLock ? WorkerWriteLock.busyTries(lock) : undefined;
}

/**
 * Waits for `attempt` (a try-lock) to succeed, retrying every `stepMs`
 * (default 5), until `timeoutMs` passes: `true` once taken, `false` at the
 * deadline. For startup's waits (the shared presence lock).
 *
 * @since v2.0 (Phase 19)
 */
export async function waitForLock(
  attempt: () => boolean,
  options: { readonly timeoutMs: number; readonly stepMs?: number; readonly timer?: () => number },
): Promise<boolean> {
  const timer = options.timer ?? (() => performance.now());
  const deadline = timer() + options.timeoutMs;
  for (;;) {
    if (attempt()) return true;
    if (timer() >= deadline) return false;
    await delay(options.stepMs ?? 5);
  }
}

/**
 * The fairness yield (module comment): waits `ms` without blocking the event
 * loop. Whole milliseconds on a timer; a fraction of one on `setImmediate`
 * turns, since Node's timers don't go below 1 ms.
 *
 * @since v2.0 (Phase 19)
 */
export async function yieldHandoff(ms: number, timer: () => number = () => performance.now()): Promise<void> {
  if (!(ms > 0)) return;
  if (ms >= 1) {
    await delay(Math.round(ms));
    return;
  }
  const until = timer() + ms;
  while (timer() < until) await new Promise<void>((resolve) => setImmediate(resolve));
}
