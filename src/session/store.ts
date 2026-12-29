/**
 * A person's session in the state store (21C contracts §2.3, §2.4 "Words", §6.3): the record's names, one read, and what
 * a batch writes. The quotas (`src/pipeline/reserve.ts`) use it for direct calls; no entry point switches that on yet.
 *
 * A person is named only by the keyed digest of their `userKey`, under the deployment's principal key. After a change of
 * that key a session is still read under the older one, and the next write moves it.
 *
 * @since v2.0 (Phase 21)
 */
import { keyedDigest } from '../crypto/digest.js';
import { retiredRing } from '../keys/provider.js';
import type { LoadedKeyRing } from '../keys/provider.js';
import type { CommitBatch, StateStore } from '../state/store.js';
import { emptySession, mergeSession, parseSession, sessionEnded, worthWriting } from './record.js';
import type { SessionChange, SessionRecord } from './record.js';

/** Key prefix of session records. */
export const SESSION_PREFIX = 'session/';

const SESSION_LABEL = 'mcpack-session-v1';

/** One name a person's session may have, with the check value of the key it is made with. */
export interface SessionName {
  readonly key: string;
  readonly keyCheck: string;
}

/** The names to read together: under the active principal key, and under the older one that live sessions still use. */
export interface SessionNames {
  readonly active: SessionName;
  readonly older?: SessionName;
}

/**
 * The names of a person's session. `olderKeyId`: the one retired principal key under which startup found live sessions.
 *
 * @since v2.0 (Phase 21)
 */
export function sessionNames(principalRing: LoadedKeyRing, userKey: string, olderKeyId?: string): SessionNames {
  const under = (ring: LoadedKeyRing): SessionName =>
    Object.freeze({ key: `${SESSION_PREFIX}${keyedDigest(ring, SESSION_LABEL, Buffer.from(userKey, 'utf8'))}`, keyCheck: ring.active.checkValue });
  if (olderKeyId === undefined) return Object.freeze({ active: under(principalRing) });
  const older = retiredRing(principalRing, olderKeyId);
  if (older === undefined) throw new Error(`MCPack: internal: ${JSON.stringify(olderKeyId)} isn't a retired principal key.`);
  return Object.freeze({ active: under(principalRing), older: under(older) });
}

/** A person's session as one read found it. */
export interface SessionRead {
  readonly kind: 'read';
  readonly names: SessionNames;
  /** Gate time right after the read. The view and the join use it too, so that all three agree on whether the session ended. */
  readonly now: number;
  /** Undefined when there is none, or it has ended: the next activity starts an empty one. */
  readonly record: SessionRecord | undefined;
  /** What a batch that relies on this read expects: the version under each name, 0 where there is no record. */
  readonly versions: Readonly<Record<string, number>>;
  /** Some of it, an absence included, is written by this copy and not on disk yet. */
  readonly queued: boolean;
}

/**
 * The journal is damaged: a record isn't one MCPack writes, it carries the check value of another key, or both names have
 * a live one. The call is refused `quota.store_refused` and a batch that needs the session has failed (§6.3).
 */
export interface SessionDamaged {
  readonly kind: 'damaged';
  /** The state key of the record that can't be used: a keyed digest, no name. */
  readonly key: string;
  readonly problem: 'not_a_session' | 'other_key' | 'two_sessions';
}

/**
 * Read a person's session: both names at one instant, after one catch-up with the other copies.
 *
 * @since v2.0 (Phase 21)
 */
export async function readSession(store: Pick<StateStore, 'getMany'>, names: SessionNames, clock: { now(): number }): Promise<SessionRead | SessionDamaged> {
  const all = names.older === undefined ? [names.active] : [names.active, names.older];
  const found = await store.getMany(all.map(({ key }) => key), { fresh: true });
  const now = clock.now();
  const damaged = (key: string, problem: SessionDamaged['problem']): SessionDamaged => Object.freeze({ kind: 'damaged', key, problem });
  let live: SessionRecord | undefined;
  for (const [i, { key, keyCheck }] of all.entries()) {
    if (found[i]!.version === 0) continue;
    const record = parseSession(found[i]!.value);
    if (record === undefined) return damaged(key, 'not_a_session');
    if (record.keyCheck !== keyCheck) return damaged(key, 'other_key');
    if (sessionEnded(record, now)) continue;
    if (live !== undefined) return damaged(key, 'two_sessions');
    live = record;
  }
  return Object.freeze({
    kind: 'read',
    names,
    now,
    record: live,
    versions: Object.freeze(Object.fromEntries(all.map(({ key }, i) => [key, found[i]!.version]))),
    queued: found.some((key) => key.queued),
  });
}

/** A session after a change. */
export interface SessionJoin {
  readonly record: SessionRecord;
  /**
   * What the batch puts, empty when the change needs no write: the record under the active name, and the deletion of one
   * under the older name. A batch with any of it must expect the read's `versions`.
   */
  readonly put: CommitBatch['put'];
}

/**
 * Join `change` to the session as `read` found it, or to an empty one that starts now.
 *
 * @since v2.0 (Phase 21)
 */
export function joinSession(read: SessionRead, change: SessionChange): SessionJoin {
  const { active, older } = read.names;
  const before = read.record ?? emptySession(active.keyCheck, read.now);
  const merged = mergeSession(before, change, read.now);
  if (!worthWriting(before, merged)) return Object.freeze({ record: merged, put: Object.freeze({}) });
  const record = Object.freeze({ ...merged, keyCheck: active.keyCheck });
  const moved = older !== undefined && read.versions[older.key] !== 0;
  return Object.freeze({ record, put: Object.freeze({ [active.key]: record, ...(moved ? { [older.key]: null } : {}) }) });
}
