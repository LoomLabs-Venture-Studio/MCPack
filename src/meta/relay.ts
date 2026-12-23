/**
 * The progress relay (contracts draft 3.4, docs/contracts.md §4.5): a live call whose request carries a relayable
 * `progressToken` gets a relay that passes the tool's progress to the caller under the caller's own token, unchanged
 * in type and value. Each relay is a closure over one request's `notify` function and one token; no table maps
 * tokens across requests, connections or copies. The tables here hold only counts and rates, keyed by principal
 * (`quotaKey`) and by the tokens relaying on one connection.
 *
 * The slot is taken by the gate before a call's `authorized` record is built, so the record can count a token that
 * got none, and released on every exit (`close`, idempotent). The relay's lifetime runs from dispatch to the call's
 * settlement, abort or connection close; later reports are dropped. Each report is handed to the transport at once and
 * in order (the SDK's `notify` reaches `transport.send` before it first awaits), so a tool that reports and returns
 * loses none to its own settlement; at most 32 are outstanding at a time. Time is read from a steady
 * clock, never the wall clock. Nothing is written per notification, and a notification's `message` and `_meta` are
 * not relayed in 2.0.
 *
 * @since v2.0 (Phase 21)
 */

/** A progress token as the caller sent it: a string or a safe integer. */
export type ProgressToken = string | number;

/** What the relay sends: the notification's method and the numbers only. */
export interface ProgressNotification {
  readonly method: 'notifications/progress';
  readonly params: { readonly progressToken: ProgressToken; readonly progress: number; readonly total?: number };
}

/**
 * What the wire handler gives a call: the request's own `notify` (`ctx.mcpReq.notify`) and the tokens relaying on
 * this connection. A new set for each SDK server, so over HTTP (one server per request) it never holds more than one.
 */
export interface ProgressChannel {
  readonly notify: (notification: ProgressNotification) => Promise<void>;
  readonly active: Set<string>;
}

/** One call's relay. */
export interface ProgressRelay {
  /** Passes one report on, within the bounds; never throws. */
  readonly report: (progress: number, total?: number) => void;
  /** Releases the slot and ends the relay: queued sends are discarded and later reports dropped. Idempotent. */
  readonly close: () => void;
}

/** The bounds, per copy (draft 3.4). */
export const RELAY_LIMITS = Object.freeze({
  /** Notifications a second for one call, and its burst. */
  callPerSecond: 10,
  callBurst: 10,
  /** Notifications in all for one call. */
  callTotal: 1000,
  /** Sends handed to the transport and not yet done, for one call (a slow consumer); newer ones are dropped. */
  queued: 32,
  /** Calls of one principal relaying at once. */
  principalCalls: 16,
  /** Notifications a second for one principal, over all its calls (burst: one second's worth). */
  principalPerSecond: 50,
});

/** A bucket that holds `capacity` and refills at `perSecond`, on a steady clock in ms. */
class Bucket {
  private level: number;
  private at: number;

  constructor(
    private readonly capacity: number,
    private readonly perSecond: number,
    private readonly clock: () => number,
  ) {
    this.level = capacity;
    this.at = clock();
  }

  private refill(): void {
    const now = this.clock();
    // A clock that doesn't advance (or steps back) adds nothing.
    if (now > this.at) this.level = Math.min(this.capacity, this.level + ((now - this.at) / 1000) * this.perSecond);
    this.at = Math.max(this.at, now);
  }

  has(): boolean {
    this.refill();
    return this.level >= 1;
  }

  take(): void {
    this.level -= 1;
  }

  full(): boolean {
    this.refill();
    return this.level >= this.capacity;
  }
}

interface PrincipalSlots {
  calls: number;
  readonly bucket: Bucket;
}

/** The per-copy tables. */
export interface RelayHost {
  /**
   * Takes a slot for one call and returns its relay, or undefined when it gets none: the token already relaying on
   * this connection, or the principal already has {@link RELAY_LIMITS.principalCalls} calls relaying.
   */
  take(principalKey: string, token: ProgressToken, channel: ProgressChannel, signal: AbortSignal): ProgressRelay | undefined;
}

/** The token as a key of the connection's active set: its type and value, so `1` and `'1'` differ. */
function tokenKey(token: ProgressToken): string {
  return `${typeof token}:${String(token)}`;
}

/** Whether `value` is a finite number of at least 0. */
function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/**
 * The tables of one copy. `clock` is a steady clock in ms (`performance.now` by default).
 *
 * @since v2.0 (Phase 21)
 */
export function createRelayHost(clock: () => number = () => performance.now()): RelayHost {
  const principals = new Map<string, PrincipalSlots>();
  let sweptAt = clock();

  // Entries with no call relaying and a full bucket carry nothing; dropped at most once a second.
  const sweep = (): void => {
    const now = clock();
    if (principals.size < 64 || now - sweptAt < 1000) return;
    sweptAt = now;
    for (const [key, slots] of principals) if (slots.calls === 0 && slots.bucket.full()) principals.delete(key);
  };

  const take: RelayHost['take'] = (principalKey, token, channel, signal) => {
    if (signal.aborted) return undefined;
    const key = tokenKey(token);
    if (channel.active.has(key)) return undefined;
    sweep();
    let slots = principals.get(principalKey);
    if (slots === undefined) {
      slots = { calls: 0, bucket: new Bucket(RELAY_LIMITS.principalPerSecond, RELAY_LIMITS.principalPerSecond, clock) };
      principals.set(principalKey, slots);
    }
    if (slots.calls >= RELAY_LIMITS.principalCalls) return undefined;
    slots.calls += 1;
    channel.active.add(key);

    const own = slots;
    const bucket = new Bucket(RELAY_LIMITS.callBurst, RELAY_LIMITS.callPerSecond, clock);
    // Sends handed to the transport and not yet done: at most `queued`, newer reports dropped (a slow consumer).
    let outstanding = 0;
    let closed = false;
    let sent = 0;
    let last = -1;

    const close = (): void => {
      if (closed) return;
      closed = true;
      signal.removeEventListener('abort', close);
      channel.active.delete(key);
      own.calls -= 1;
    };
    signal.addEventListener('abort', close, { once: true });

    const report = (progress: number, total?: number): void => {
      try {
        if (closed) return;
        // Per notification: finite, at least 0, `progress` increasing (a bad `total` drops the notification).
        if (!isFiniteNonNegative(progress) || progress <= last) return;
        if (total !== undefined && !isFiniteNonNegative(total)) return;
        if (sent >= RELAY_LIMITS.callTotal || outstanding >= RELAY_LIMITS.queued) return;
        if (!bucket.has() || !own.bucket.has()) return;
        bucket.take();
        own.bucket.take();
        sent += 1;
        last = progress;
        // Handed over at once and in order, so a tool's last report is not lost to its own settlement; a send that
        // fails (a closed stream, a client that took a plain JSON response) is dropped quietly.
        outstanding += 1;
        let done: Promise<void>;
        try {
          done = Promise.resolve(
            channel.notify({
              method: 'notifications/progress',
              params: { progressToken: token, progress, ...(total === undefined ? {} : { total }) },
            }),
          );
        } catch {
          done = Promise.resolve();
        }
        void done
          .catch(() => undefined)
          .finally(() => {
            outstanding -= 1;
          });
      } catch {
        // Never throws.
      }
    };

    return Object.freeze({ report, close });
  };

  return Object.freeze({ take });
}
