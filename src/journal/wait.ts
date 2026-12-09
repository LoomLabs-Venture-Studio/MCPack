/**
 * How a copy waits for the journal's OS locks (ADR-001 §4.3, §4.7 items 1 and
 * 11; D-19-01, D-19-02; T-M9; plan 19-08).
 *
 * `node:sqlite` can't block until a lock is free: every lock attempt is a
 * try-lock (`busy_timeout = 0`, D-19-02), so a copy waits in JavaScript. How
 * it waits for the **write lock** is the strategy T-M9 (plan 19-01) chose,
 * and only this module depends on that choice:
 * - {@link WriteLock}: the write lock, taken for each batch (the writer) and
 *   at startup (the store's `open`);
 * - {@link waitForLock}: a startup wait for any other try-lock (the shared
 *   presence lock), with a deadline.
 *
 * **Fairness** (plan 19-08 Task 1). A strategy reports
 * {@link WriteLock.contended}: whether it learned that another copy is
 * waiting or writing (a busy result on one of its own tries, or a waiting
 * copy's signal while it held the lock, when the strategy has one). A
 * contended copy that wants the lock again right after releasing it first
 * yields {@link WriteLock.handoffWindowMs}, so a waiting copy takes it first.
 * The writer applies the yield ({@link yieldHandoff}); the strategy only
 * says when and how long.
 *
 * **Interim.** Until 19-01's decision is merged, {@link createWriteLock} is
 * 19-07's plain retry (one try per millisecond). The interface is what the
 * chosen strategy implements; nothing outside this module changes when it
 * drops in.
 *
 * @since v2.0 (Phase 19)
 */
import type { LockProvider } from './locks.js';

/**
 * The journal's write lock as one copy takes it (module comment).
 *
 * @since v2.0 (Phase 19)
 */
export interface WriteLock {
  /** The strategy's name, for tests and diagnostics. */
  readonly strategy: string;
  /**
   * Takes the write lock, waiting the strategy's way. Resolves `true` once
   * this process holds it; `false` when `signal` aborted or `timeoutMs`
   * passed first, holding nothing.
   */
  acquire(options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number }): Promise<boolean>;
  /** Releases the lock (synchronous: the writer awaits nothing after `fsync`). Does nothing when it isn't held. */
  release(): void;
  /** Whether this process holds the lock. */
  readonly held: boolean;
  /**
   * The fairness signal: the last acquisition met a busy try, or a waiting
   * copy signalled while this copy held the lock.
   */
  readonly contended: boolean;
  /** How long a contended copy yields after a release before trying again, in ms (may be below 1). */
  readonly handoffWindowMs: number;
  /** Releases the lock if held and stops whatever the strategy watches. Idempotent. */
  close(): void;
}

/** @since v2.0 (Phase 19) */
export interface WriteLockOptions {
  /** The try-locks (`tryExclusive('write')`). */
  readonly locks: LockProvider;
  /** The journal directory, for a strategy that keeps a file beside the journal. */
  readonly dir: string;
  /** Jitter source; default `Math.random`. */
  readonly random?: () => number;
  /** A millisecond clock for deadlines; default `performance.now`. */
  readonly timer?: () => number;
}

/** The interim retry interval, in ms (19-07's plain retry). */
const INTERIM_RETRY_MS = 1;

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The copy's write lock, with the strategy 19-01 chose (module comment;
 * interim: a plain retry every millisecond).
 *
 * @since v2.0 (Phase 19)
 */
export function createWriteLock(options: WriteLockOptions): WriteLock {
  const { locks } = options;
  const timer = options.timer ?? (() => performance.now());
  let contended = false;
  let closed = false;
  return {
    strategy: 'interim-poll',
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
        await delay(INTERIM_RETRY_MS);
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
    handoffWindowMs: INTERIM_RETRY_MS + 1,
    close() {
      if (closed) return;
      closed = true;
      locks.release('write');
    },
  };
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
