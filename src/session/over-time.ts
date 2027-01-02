/**
 * Sessions over time (21C contracts §6.3, §6.4): which ones a sweep or a compaction deletes, the sweep, what a clock
 * reset does to them, and the check of their principal keys at startup.
 *
 * A record that isn't one MCPack writes ({@link parseSession}) says nothing about its end. Only the sweep deletes it, once
 * the sweeping copy has seen it unchanged for as long as a session lasts ({@link createUnreadableSessions}). A compaction
 * restates it: the next start may rebuild the snapshot from `journal.kept` alone, so what one copy remembers can't decide.
 *
 * @since v2.0 (Phase 21)
 */
import { isDeepStrictEqual } from 'node:util';
import { parseKeyedDigest } from '../journal/format.js';
import type { LoadedKeyRing } from '../keys/provider.js';
import type { CommitBatch, CommitResult, StateStore, Versioned } from '../state/store.js';
import { lowerSession, parseSession, sessionEnded, sessionEndsAt } from './record.js';
import type { ClockLowering, SessionRecord } from './record.js';
import { SESSION_PREFIX } from './store.js';

/** The most sessions one sweep deletes; the next one goes on. */
export const SWEEP_SESSIONS = 1_024;

/** The most sessions, or holds, one batch changes. */
export const SESSION_BATCH = 64;

/**
 * Whether a sweep or a compaction at gate time `now` deletes this value: a session that has ended. One that a clock
 * reset lowered from this very time only looks ended until the gate's clock is lowered too, so it stays.
 *
 * @since v2.0 (Phase 21)
 */
export function sessionSpent(value: unknown, now: number): boolean {
  const record = parseSession(value);
  return record !== undefined && spentAt(record, now);
}

const spentAt = (record: SessionRecord, now: number): boolean => record.reset !== now && sessionEnded(record, now);

/** The ID of the principal key that a session's name is made with. */
const keyIdOf = (key: string): string | undefined => parseKeyedDigest(key.slice(SESSION_PREFIX.length))?.keyId;

/** How often, at most, a running copy says that there are session records nobody can read. */
const UNREADABLE_LINE_EVERY_MS = 3_600_000;

/**
 * The operator line for session records that aren't ones MCPack writes **[DOCUMENTED]**: how many, never whose, and how
 * many of them no call reads, since the principal key in their name isn't loaded.
 *
 * @since v2.0 (Phase 21)
 */
export function unreadableSessionsLine(count: number, notLoaded = 0): string {
  return (
    `MCPack: warning: session records in the journal that can't be read: ${count}. Calls of the people they belong to are refused until the sweep ` +
    'deletes the records, once it has seen them unchanged for 24 hours and a minute.' +
    (notLoaded === 0 ? '' : ` Of these, under principal keys that aren't loaded: ${notLoaded}. Calls of those people aren't refused: they start with an empty session.`)
  );
}

/** What one copy remembers of the session records that nobody can read (§6.3). A restart begins anew. */
export interface UnreadableSessions {
  /** Tell the operator of these records, if there are any. */
  tell(keys: readonly string[]): void;
  /** A call met this record: tells the operator, unless this copy has already told of it. */
  met(key: string): void;
  /**
   * A sweep at gate time `now` found these, all there are; the ones to delete. Nobody can write over such a record, since
   * every change needs a readable read, so after as long as a session lasts its person's session has ended. Values are
   * compared, not versions: a compaction gives every record a new version. Says so at most once an hour.
   */
  spent(found: ReadonlyMap<string, unknown>, now: number): ReadonlySet<string>;
}

/**
 * `loaded`: whether a principal key with this ID is loaded. `timer`: a steady clock in ms, for the line's hour.
 *
 * @since v2.0 (Phase 21)
 */
export function createUnreadableSessions(log: (line: string) => void, loaded: (keyId: string) => boolean, timer: () => number = () => performance.now()): UnreadableSessions {
  let seen = new Map<string, { readonly value: unknown; readonly since: number }>();
  let told: number | undefined;
  /** The records told of, until they are deleted. */
  const known = new Set<string>();
  const tell = (keys: readonly string[]): void => {
    if (keys.length === 0) return;
    told = timer();
    for (const key of keys) known.add(key);
    const read = keys.filter((key) => {
      const id = keyIdOf(key);
      return id !== undefined && loaded(id);
    });
    log(unreadableSessionsLine(keys.length, keys.length - read.length));
  };
  return Object.freeze({
    tell,
    met: (key) => void (known.has(key) || tell([key])),
    spent(found, now) {
      const next = new Map<string, { readonly value: unknown; readonly since: number }>();
      const spent = new Set<string>();
      for (const [key, value] of found) {
        const before = seen.get(key);
        // A clock reset may have taken the gate's time back: then the wait begins again.
        const since = before !== undefined && isDeepStrictEqual(before.value, value) ? Math.min(before.since, now) : now;
        next.set(key, { value, since });
        if (!sessionEnded({ lastActivity: since }, now)) continue;
        spent.add(key);
        known.delete(key);
      }
      seen = next;
      if (told === undefined || timer() - told >= UNREADABLE_LINE_EVERY_MS) tell([...next.keys()].filter((key) => !spent.has(key)));
      return spent;
    },
  } satisfies UnreadableSessions);
}

/** One key to change, at the version it was read with. */
export interface Change {
  readonly expect: Readonly<Record<string, number>>;
  readonly put: CommitBatch['put'];
}

/** Lost: another batch changed something it expected. Stop: nothing more can or may be written now. */
type BatchAnswer = 'written' | 'lost' | 'stop';

/** `changes` in batches of {@link SESSION_BATCH}; a batch that loses is tried again one change at a time, and one that loses alone is left. */
async function inBatches(changes: readonly Change[], commit: (batch: Change) => Promise<BatchAnswer>): Promise<void> {
  for (let i = 0; i < changes.length; i += SESSION_BATCH) {
    const part = changes.slice(i, i + SESSION_BATCH);
    const whole = await commit({ expect: Object.assign({}, ...part.map((c) => c.expect)), put: Object.assign({}, ...part.map((c) => c.put)) });
    if (whole === 'stop') return;
    if (whole === 'written' || part.length === 1) continue;
    for (const change of part) if ((await commit(change)) === 'stop') return;
  }
}

/** Whether another batch changed something that this one expected. */
export const isLost = (conflict: string): boolean => conflict.startsWith('version:') || conflict === 'cross_copy';

/** What a sweep needs of the sweep duty (`SweepOptions` in src/holds/hold-store.ts). */
export interface SweepFence {
  readonly fence?: () => Readonly<Record<string, number>> | null;
  readonly fenceRefused?: (fence: Readonly<Record<string, number>>) => void;
}

/** The journal won't take the record itself, now or at the next start. */
const OF_THE_RECORD: ReadonlySet<string> = new Set(['record_invalid', 'record_too_large', 'batch_too_large']);

/**
 * Write what a sweep changes, {@link SESSION_BATCH} at a time, each batch with the sweep duty's fence: a copy that lost
 * the duty writes nothing more. A change that loses alone, or that the journal won't take, is left for the next sweep and
 * holds up no other; after any other refusal nothing more is sent.
 *
 * @since v2.0 (Phase 22)
 */
export async function sweepInBatches(store: StateStore, changes: readonly Change[], { fence, fenceRefused }: SweepFence): Promise<void> {
  await inBatches(changes, async ({ expect, put }) => {
    const held = fence === undefined ? {} : fence();
    if (held === null) return 'stop';
    const done = await store.commit({ expect: { ...held, ...expect }, put });
    if (done.ok) return 'written';
    if (Object.keys(held).some((key) => done.conflict === `version:${key}`)) {
      fenceRefused?.(held);
      return 'stop';
    }
    return isLost(done.conflict) || OF_THE_RECORD.has(done.conflict) ? 'lost' : 'stop';
  });
}

/** What the sweep of sessions needs. */
export interface SessionSweepOptions extends SweepFence {
  readonly now: number;
  /** What this copy remembers of the records that nobody can read; without it they are left. */
  readonly unreadable?: UnreadableSessions;
}

/**
 * Delete the sessions that have ended, and the records that nobody can read when their time has come, at most
 * {@link SWEEP_SESSIONS}, each at the version read: one renewed meanwhile stays. Each batch carries the sweep duty's fence, so a copy that lost the duty deletes nothing.
 *
 * @since v2.0 (Phase 21)
 */
export async function sweepSessions(store: StateStore, { now, unreadable, ...duty }: SessionSweepOptions): Promise<void> {
  const ended = new Map<string, number>();
  const damaged = new Map<string, Versioned<unknown>>();
  for await (const [key, entry] of store.scan(SESSION_PREFIX)) {
    const record = parseSession(entry.value);
    if (record === undefined) damaged.set(key, entry);
    else if (spentAt(record, now)) ended.set(key, entry.version);
  }
  const gone = unreadable?.spent(new Map([...damaged].map(([key, { value }]) => [key, value])), now) ?? [];
  for (const key of gone) ended.set(key, damaged.get(key)!.version);
  const spent = [...ended].slice(0, SWEEP_SESSIONS).map(([key, version]): Change => ({ expect: { [key]: version }, put: { [key]: null } }));
  await sweepInBatches(store, spent, duty);
}

/** The operator's request at the version read: whoever processes it changes that. */
export interface ResetGuard {
  readonly key: string;
  readonly version: number;
  /**
   * Waits for a batch that outlasted the durable wait, within the one time the whole reset has for that
   * (`applyClockReset`): how it ended, or `durable_timeout` if that isn't known by then. Without it nothing is waited for.
   */
  readonly wait?: (ended: Promise<CommitResult>) => Promise<CommitResult>;
}

/** {@link commitAtReset}: an earlier batch of this start was lost, and this one with it. */
const FELL_WITH_EARLIER = 'earlier_batch_lost';

/**
 * Commit one batch of a clock reset, expecting `guard` too, and wait until it has ended: one that is only queued can
 * still be lost to another copy that performs the same reset, and then what only it changed would stay as it was.
 *
 * `version:<the request>` means that another copy has processed the request. The journal gives the same answer when an
 * earlier queued batch of this copy was lost: every batch of a reset expects the request, so they fall together
 * (D-19-09's cascade), and nobody may have made what fell. Since every batch of a reset is committed through here, none
 * is queued behind another. Should it happen all the same, the request still waits: `earlier_batch_lost`.
 *
 * @since v2.0 (Phase 21)
 */
export async function commitAtReset(store: StateStore, batch: CommitBatch, guard: ResetGuard): Promise<CommitResult> {
  let end!: (result: CommitResult) => void;
  const ended = new Promise<CommitResult>((resolve) => (end = resolve));
  let done = await store.commit(
    { ...batch, expect: { [guard.key]: guard.version, ...batch.expect } },
    { onLate: () => end({ ok: true }), onLost: (conflict) => end({ ok: false, conflict }) },
  );
  if (!done.ok && done.conflict === 'durable_timeout' && guard.wait !== undefined) done = await guard.wait(ended);
  if (done.ok || done.conflict !== `version:${guard.key}`) return done;
  const request = await store.get(guard.key, { fresh: true });
  return request?.version === guard.version ? { ok: false, conflict: FELL_WITH_EARLIER } : done;
}

/**
 * {@link commitAtReset} for the hold sweep and the plans' expiry at a clock reset. They write one batch for each hold or
 * plan, without commit options, and pass over one that isn't written. That is right for a lost one: it has ended before
 * the next is sent, so only another copy that performs the same reset can have changed that hold or plan, in the same
 * way. The sweep also leaves a hold whose record the journal won't take, as it always does: a start that refused for it
 * would refuse for good. After a batch that failed, or isn't known to be on disk in time, nothing more is sent, and
 * `check` throws: the start stops, and the next one goes on.
 *
 * @since v2.0 (Phase 21)
 */
export function commitsAtReset(store: StateStore, guard: ResetGuard): { readonly commit: (batch: CommitBatch) => Promise<CommitResult>; readonly check: () => void } {
  let stopped: { readonly error: unknown } | undefined;
  const check = (): void => {
    if (stopped !== undefined) throw stopped.error;
  };
  return {
    check,
    async commit(batch) {
      check();
      try {
        const done = await commitAtReset(store, batch, guard);
        if (done.ok || isLost(done.conflict) || OF_THE_RECORD.has(done.conflict)) return done;
        throw new Error(notWritten('a batch of plans or holds', done.conflict));
      } catch (error: unknown) {
        stopped = { error };
        throw error;
      }
    },
  };
}

/** Why {@link commitAtReset} didn't write `what`, for the refusal of the start. */
export function notWritten(what: string, conflict: string): string {
  if (conflict === 'durable_timeout') return `the journal didn't confirm ${what} in time`;
  if (conflict === 'journal_failed') return 'the journal failed';
  if (conflict === FELL_WITH_EARLIER) return 'another copy that started at the same time wrote first';
  return `the journal refused ${what}: ${conflict}`;
}

/**
 * Write what a clock reset changes, each batch at the version of the operator's request ({@link commitAtReset}) and
 * each known to have ended before the next: once another copy has processed the request nothing more is written. Within
 * one reset a change that loses alone was made by another copy that performs the same reset, so it is done.
 *
 * @throws When a batch failed, or isn't known to be on disk in time: the start stops, and the next one goes on.
 */
export async function writeAtReset(store: StateStore, changes: readonly Change[], guard: ResetGuard): Promise<void> {
  await inBatches(changes, async (batch) => {
    const done = await commitAtReset(store, batch, guard);
    if (done.ok) return 'written';
    if (done.conflict === `version:${guard.key}`) return 'stop';
    if (isLost(done.conflict)) return 'lost';
    throw new Error(notWritten('a batch of sessions or stored answers', done.conflict));
  });
}

/** Whether the journal holds any session record. Without one a clock reset changes no stored answer either: there is nothing it could outlive. */
export async function hasSessions(store: StateStore): Promise<boolean> {
  for await (const _ of store.scan(SESSION_PREFIX, { fresh: true })) return true;
  return false;
}

/** A clock reset that changes more sessions than this says so first. */
const MANY_SESSIONS = 1_000;

/**
 * The operator line before a clock reset that changes many sessions **[DOCUMENTED]**: each batch waits for the disk, so
 * the start takes longer than the operator is used to.
 *
 * @since v2.0 (Phase 21)
 */
export function manySessionsLine(count: number): string {
  return `MCPack: the clock reset lowers or deletes ${count} sessions before the gate starts, which can take a while. If this start is stopped, the next one goes on from there.`;
}

/**
 * The sessions' part of a clock reset ({@link lowerSession}): those that had ended at the old mark are deleted, every
 * other one is lowered. Every stored answer has to be lowered before.
 *
 * @since v2.0 (Phase 21)
 */
export async function lowerSessions(store: StateStore, at: ClockLowering, guard: ResetGuard, log?: (line: string) => void): Promise<void> {
  const changes: Change[] = [];
  for await (const [key, { value, version }] of store.scan(SESSION_PREFIX, { fresh: true })) {
    const record = parseSession(value);
    if (record === undefined) continue;
    const lowered = lowerSession(record, at);
    if (lowered !== record) changes.push({ expect: { [key]: version }, put: { [key]: lowered } });
  }
  if (changes.length > MANY_SESSIONS) log?.(manySessionsLine(changes.length));
  await writeAtReset(store, changes, guard);
}

/** What the check of the sessions' principal keys looks at. */
export interface SessionKeyCheck {
  /** The principal keys of this start. */
  readonly ring: LoadedKeyRing;
  /** The journal's active principal key: before a switch at this start, the one it replaces. */
  readonly journalKeyId: string;
  /** Gate time; with a clock reset waiting, the time that reset will give. */
  readonly now: number;
  /** A clock reset that this start will perform: the sessions are judged as it leaves them. */
  readonly reset?: ClockLowering;
  /** Told of each record that isn't one MCPack writes. */
  readonly unreadable?: (key: string) => void;
}

/**
 * The one older principal key that live sessions still use, for `sessionNames`; undefined when there is none.
 * Checked at every start, before it writes anything (§6.3).
 *
 * A record that isn't one MCPack writes counts as a live session of its key when that key is loaded, so that it is read,
 * and its person refused, not forgotten; the earliest a sweep deletes it is a session's length from now. When its key
 * isn't loaded it refuses nothing: with a lost key, no copy could start any more to delete it.
 *
 * @throws When a live session's key isn't loaded, or has other bytes, and when live sessions need two older keys: with
 *   either, somebody's session would be lost without a word.
 * @since v2.0 (Phase 21)
 */
export async function olderSessionKey(store: Pick<StateStore, 'scan'>, { ring, journalKeyId, now, reset, unreadable }: SessionKeyCheck): Promise<string | undefined> {
  type Users = { readonly id: string; count: number; until: number };
  const missing = new Map<string, Users>();
  const older = new Map<string, Users>();
  const add = (group: Map<string, Users>, id: string, until: number): void => {
    const users = group.get(id) ?? { id, count: 0, until: 0 };
    group.set(id, users);
    users.count += 1;
    users.until = Math.max(users.until, until);
  };
  for await (const [key, { value }] of store.scan(SESSION_PREFIX, { fresh: true })) {
    const id = keyIdOf(key);
    const record = parseSession(value);
    if (record === undefined) unreadable?.(key);
    if (id === undefined) continue;
    const held = ring.byId(id);
    if (record === undefined) {
      if (held !== undefined && id !== ring.active.id) add(older, id, sessionEndsAt({ lastActivity: now }));
      continue;
    }
    const live = reset === undefined ? record : lowerSession(record, reset);
    if (live === null || sessionEnded(live, now)) continue;
    const loaded = held?.checkValue === live.keyCheck;
    if (!loaded || id !== ring.active.id) add(loaded ? older : missing, id, sessionEndsAt(live));
  }
  const lastFirst = (users: Iterable<Users>): Users[] => [...users].sort((a, b) => b.until - a.until);
  const time = (ms: number): string => new Date(ms).toISOString();
  const [gone] = lastFirst(missing.values());
  if (gone !== undefined) {
    throw new Error(`MCPack: ${gone.count} sessions still need the principal key "${gone.id}", until ${time(gone.until)}. Keep it in config.keys until then.`);
  }
  if (older.size > 1) {
    const [last] = lastFirst([...older.values()].filter(({ id }) => id !== journalKeyId));
    throw new Error(`MCPack: the principal key can't change again yet: ${last!.count} sessions still use "${last!.id}", from before the last change, until ${time(last!.until)}.`);
  }
  return [...older.keys()][0];
}
