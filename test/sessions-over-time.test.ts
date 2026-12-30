/**
 * Sessions over time (21C contracts §6.3, §6.4; SS-7 and the parts of SS-9 that need a real journal): the sweep, compaction,
 * the check of the principal keys at startup, and a clock reset. The model of the reset is session-reset-model.test.ts.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import { SESSION_IDLE_MS } from '../src/contracts.js';
import type { CallContext, RiskEngine } from '../src/contracts.js';
import type { Digest } from '../src/crypto/digest.js';
import { holdKeyOf, lowerAnswers, resultKeyOf } from '../src/holds/hold-store.js';
import type { CallHoldRecord } from '../src/holds/hold-store.js';
import { CARRIED_KEY } from '../src/journal/chain.js';
import { buildSnapshot } from '../src/journal/compaction.js';
import { CLOCK_RESET_KEY } from '../src/journal/file-store.js';
import type { ClockResetRequest } from '../src/journal/file-store.js';
import { nodeRawFs } from '../src/journal/fileops.js';
import { runMcpackCli } from '../src/journal/tool.js';
import { validateRing } from '../src/keys/provider.js';
import type { LoadedKeyRing } from '../src/keys/provider.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { applyClockReset, clockResetRefusal, startAssembled } from '../src/serve.js';
import type { Assembled, JournalIo, JournalSetup, JournalSlot } from '../src/serve.js';
import { commitAtReset, createUnreadableSessions, lowerSessions, manySessionsLine, olderSessionKey, SESSION_BATCH, SWEEP_SESSIONS, sweepSessions, unreadableSessionsLine, writeAtReset } from '../src/session/over-time.js';
import type { ResetGuard } from '../src/session/over-time.js';
import { emptySession, lowerSession, MARK_MS, mergeSession, sessionEnded, sessionEndsAt } from '../src/session/record.js';
import type { SessionRecord } from '../src/session/record.js';
import { joinSession, readSession, SESSION_PREFIX, sessionNames } from '../src/session/store.js';
import type { SessionNames, SessionRead } from '../src/session/store.js';
import { createGateClock, createMemoryStateStore } from '../src/state/memory-store.js';
import type { GateClock } from '../src/state/memory-store.js';
import type { CommitBatch, CommitResult, StateStore } from '../src/state/store.js';
import type { MCPackConfig } from '../src/types.js';
import { assembleEnforcing } from './support/enforce.js';
import { ALICE, BOB, journalHome, json, key, lockTable, OPS, ring, RULEBOOK, startGate, T0 } from './support/journal-gate.js';
import type { GateKeys, JournalGate, JournalHome } from './support/journal-gate.js';
import { separateApprover, separateApproverMapping } from './support/separate-approver.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** The first ms at which a session last active at T0 has ended. */
const ENDED = T0 + SESSION_IDLE_MS + 60_001;
const [P1, P2, P3] = [key('p1'), key('p2'), key('p3')] as const;
const old = ring(P1);
const C1 = key('c1');
/** The store key of a hold made under the content key `c1`. */
const holdAt = (id: string): string => holdKeyOf(ring(C1), id);

const session = (lastActivity: number, names: SessionNames, more: Partial<SessionRecord> = {}): SessionRecord =>
  ({ ...mergeSession(emptySession(names.active.keyCheck, lastActivity), { tool: 'read_customer', classes: ['pii'] }, lastActivity), ...more });
const nameOf = (person: string, under: LoadedKeyRing = old): SessionNames => sessionNames(under, person);
const keyOf = (person: string, under?: LoadedKeyRing): string => nameOf(person, under).active.key;
const put = (entries: readonly (readonly [string, unknown])[]): CommitBatch => ({ put: Object.fromEntries(entries) });
async function keysOf(store: StateStore, prefix = SESSION_PREFIX): Promise<string[]> {
  const keys: string[] = [];
  for await (const [at] of store.scan(prefix)) keys.push(at);
  return keys.sort();
}
/** `store`, noting each batch and letting `answer` decide instead of it. */
function watched(store: StateStore, answer: (batch: CommitBatch, n: number) => Promise<CommitResult | undefined> | CommitResult | undefined = () => undefined) {
  const batches: CommitBatch[] = [];
  const commit = async (batch: CommitBatch): Promise<CommitResult> => (await answer(batch, batches.push(batch))) ?? store.commit(batch);
  return { store: { ...store, commit } as StateStore, batches };
}
const sizes = (batches: readonly CommitBatch[]): number[] => batches.map((batch) => Object.keys(batch.put ?? {}).length);

const textOf = (result: { content?: unknown }): string => JSON.stringify(result.content);

const homes: JournalHome[] = [];
const stops: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
  vi.restoreAllMocks();
});
afterAll(async () => {
  for (const home of homes) await rm(home.root, { recursive: true, force: true });
});
async function newHome(): Promise<JournalHome> {
  const home = await journalHome('mcpack-st-');
  homes.push(home);
  return home;
}

describe('SS-7: the sweep', () => {
  it('deletes only sessions that have ended, to the ms, and leaves what is not a session', async () => {
    const store = createMemoryStateStore();
    await store.commit(put([[keyOf('ended'), session(T0, nameOf('ended'))], [keyOf('live'), session(T0 + 1, nameOf('live'))], [keyOf('damaged'), { ...session(T0, nameOf('damaged')), v: 9 }]]));
    await sweepSessions(store, { now: ENDED });
    expect(await keysOf(store)).toEqual([keyOf('live'), keyOf('damaged')].sort());
  });

  it('1,024 a turn in batches of 64; the next turn goes on', async () => {
    const memory = createMemoryStateStore();
    const persons = Array.from({ length: SWEEP_SESSIONS + 70 }, (_, i) => `p-${i}`);
    await memory.commit(put(persons.map((person) => [keyOf(person), session(T0, nameOf(person))])));
    const { store, batches } = watched(memory);
    await sweepSessions(store, { now: ENDED });
    expect(sizes(batches)).toEqual(Array.from({ length: 16 }, () => SESSION_BATCH));
    expect(await keysOf(store)).toHaveLength(70);
    await sweepSessions(store, { now: ENDED });
    expect(sizes(batches).slice(16)).toEqual([64, 6]);
    expect(await keysOf(store)).toEqual([]);
  });

  it('a session renewed after it was read stays: its batch loses, and the others go one at a time', async () => {
    const memory = createMemoryStateStore();
    const persons = Array.from({ length: 5 }, (_, i) => `p-${i}`);
    await memory.commit(put(persons.map((person) => [keyOf(person), session(T0, nameOf(person))])));
    const { store, batches } = watched(memory, async (_batch, n) => {
      if (n === 1) await memory.commit(put([[keyOf('p-2'), session(ENDED, nameOf('p-2'))]]));
      return undefined;
    });
    await sweepSessions(store, { now: ENDED });
    expect(sizes(batches)).toEqual([5, 1, 1, 1, 1, 1]);
    expect(await keysOf(store)).toEqual([keyOf('p-2')]);
  });

  it("every batch carries the duty's fence; a copy that lost the duty deletes nothing more, and the duty is told", async () => {
    const memory = createMemoryStateStore();
    const persons = Array.from({ length: 70 }, (_, i) => `p-${i}`);
    await memory.commit(put([['duty/sweep', 1], ...persons.map((person) => [keyOf(person), session(T0, nameOf(person))] as const)]));
    const fence = { 'duty/sweep': (await memory.get('duty/sweep'))!.version };
    const refused: unknown[] = [];
    const { store, batches } = watched(memory, async (_batch, n) => {
      if (n === 2) await memory.commit({ put: { 'duty/sweep': 2 } });
      return undefined;
    });
    await sweepSessions(store, { now: ENDED, fence: () => fence, fenceRefused: (f) => refused.push(f) });
    expect([sizes(batches), refused, (await keysOf(store)).length]).toEqual([[64, 6], [fence], 6]);
    expect(batches.every((batch) => batch.expect!['duty/sweep'] === fence['duty/sweep'])).toBe(true);
    await sweepSessions(store, { now: ENDED, fence: () => null });
    expect(batches).toHaveLength(2);
  });

  it('a batch the store does not take for another reason ends the turn', async () => {
    const memory = createMemoryStateStore();
    await memory.commit(put(Array.from({ length: 130 }, (_, i) => [keyOf(`p-${i}`), session(T0, nameOf(`p-${i}`))] as const)));
    const { store, batches } = watched(memory, () => ({ ok: false, conflict: 'durable_timeout' }));
    await sweepSessions(store, { now: ENDED });
    expect(batches).toHaveLength(1);
  });
});

describe('SS-7: session records that nobody can read', () => {
  const damaged = (person: string, more: object = {}) => ({ ...session(T0, nameOf(person)), v: 9, ...more });
  /** A sweeping copy: its log, a steady clock of its own, and one sweep at gate time `now`. */
  function sweeper(store: StateStore) {
    const log: string[] = [];
    const steady = { t: 0 };
    const unreadable = createUnreadableSessions((line) => log.push(line), (id) => id === 'p1', () => steady.t);
    return { log, steady, unreadable, sweep: (now: number) => sweepSessions(store, { now, unreadable }) };
  }

  it('the sweep deletes one it has seen unchanged for 24 hours and a minute, to the ms; a new version of the same value is no change, another value is; a new copy begins anew', async () => {
    const store = createMemoryStateStore();
    await store.commit(put([[keyOf('a'), damaged('a')], [keyOf('b'), damaged('b')], [keyOf('c'), 'not a record'], [keyOf('live'), session(ENDED, nameOf('live'))]]));
    const { sweep } = sweeper(store);
    // Long after the times the records name: those say nothing.
    const from = T0 + 30 * DAY;
    await store.commit(put([[keyOf('live'), session(from + DAY, nameOf('live'))]]));
    await sweep(from);
    // As a compaction or another copy gives it back: a new version, an equal value, its parts in another order.
    await store.commit(put([[keyOf('a'), Object.fromEntries(Object.entries(damaged('a')).reverse())], [keyOf('b'), damaged('b', { v: 8 })]]));
    await sweep(from + HOUR);
    await sweep(from + SESSION_IDLE_MS + 60_000);
    expect(await keysOf(store)).toEqual(['a', 'b', 'c', 'live'].map((person) => keyOf(person)).sort());
    await sweeper(store).sweep(from + SESSION_IDLE_MS + 60_001);
    expect(await keysOf(store)).toHaveLength(4);
    await sweep(from + SESSION_IDLE_MS + 60_001);
    expect(await keysOf(store)).toEqual([keyOf('b'), keyOf('live')].sort());
    await sweep(from + HOUR + SESSION_IDLE_MS + 60_001);
    expect(await keysOf(store)).toEqual([keyOf('live')]);
  });

  it('when the gate\'s time goes back the wait begins again; a record that was gone in between is new; one changed after it was read stays', async () => {
    const memory = createMemoryStateStore();
    await memory.commit(put([[keyOf('a'), damaged('a')]]));
    let first = true;
    const { store } = watched(memory, async () => {
      if (first) await memory.commit(put([[keyOf('a'), damaged('a', { v: 8 })]]));
      first = false;
      return undefined;
    });
    const { sweep } = sweeper(store);
    await sweep(T0 + 30 * DAY);
    await sweep(T0);
    await sweep(ENDED - 1);
    expect(await keysOf(store)).toHaveLength(1);
    await sweep(ENDED);
    expect((await store.get(keyOf('a')))!.value).toMatchObject({ v: 8 });
    await memory.commit({ put: { [keyOf('a')]: null } });
    await sweep(ENDED + 1);
    await memory.commit(put([[keyOf('a'), damaged('a')]]));
    await sweep(ENDED + 2 * DAY);
    expect(await keysOf(store)).toHaveLength(1);
  });

  it('the operator is told how many there are, never whose: at most once an hour on a steady clock, and not of one that this sweep deletes', async () => {
    const store = createMemoryStateStore();
    await store.commit(put([[keyOf('a'), damaged('a')], [keyOf('b'), damaged('b')]]));
    const { log, steady, sweep, unreadable } = sweeper(store);
    unreadable.tell([]);
    unreadable.tell([keyOf('x')]);
    expect(log.splice(0)).toEqual([unreadableSessionsLine(1)]);
    // Those no call reads: under a principal key that isn't loaded, or under a name that MCPack doesn't give.
    unreadable.tell([keyOf('x'), keyOf('y', ring(P2)), `${SESSION_PREFIX}z`]);
    expect(log.splice(0)).toEqual([`${unreadableSessionsLine(3)} Of these, under principal keys that aren't loaded: 2. Calls of those people aren't refused: they start with an empty session.`]);
    await sweep(T0);
    steady.t = HOUR - 1;
    await sweep(T0 + 5 * HOUR);
    expect(log).toEqual([]);
    steady.t = HOUR;
    await sweep(T0 + 5 * HOUR);
    await sweep(T0 + 5 * HOUR);
    expect(log.splice(0)).toEqual([
      "MCPack: warning: session records in the journal that can't be read: 2. Calls of the people they belong to are refused until the sweep deletes the records, once it has seen them unchanged for 24 hours and a minute.",
    ]);
    steady.t = 3 * HOUR;
    await sweep(ENDED);
    expect([log, await keysOf(store)]).toEqual([[], []]);
  });
});

describe('SS-7: compaction and reopening', () => {
  it('a compaction restates live sessions and what is not a session, drops ended ones, and the journal opens again with the same records', async () => {
    const home = await newHome();
    const keys = { content: ring(key('c1')), principal: old, request: ring(key('r1')) };
    let g = await startGate(home, { keys });
    const damaged = { ...session(T0, nameOf('damaged')), v: 9 };
    await g.store.commit(put([[keyOf('ended'), session(T0, nameOf('ended'))], [keyOf('live'), session(T0 + 1, nameOf('live'))], [keyOf('damaged'), damaged]]));
    const live = await g.store.get(keyOf('live'));
    g.advance(ENDED - T0);
    expect(await g.store.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} })).toMatchObject({ done: true });
    await g.close();
    g = await startGate(home, { keys });
    expect(await keysOf(g.store)).toEqual([keyOf('live'), keyOf('damaged')].sort());
    expect((await g.store.get(keyOf('live')))!.value).toEqual(live!.value);
    expect((await g.store.get(keyOf('damaged')))!.value).toEqual(damaged);
    await g.close();
  });

  it('a content-key switch neither closes, carries nor changes a session, and a compaction after it restates it', async () => {
    const home = await newHome();
    const keys = { content: ring(key('c1')), principal: old, request: ring(key('r1')) };
    let g = await startGate(home, { keys });
    await g.store.commit(put([[keyOf('live'), session(T0, nameOf('live'))]]));
    const live = await g.store.get(keyOf('live'));
    await g.close();
    g = await startGate(home, { keys: { ...keys, content: ring(key('c2'), [keys.content.active]) } });
    expect(g.switched).toMatchObject({ closed: 0, carried: 0, to: { contentKeyId: 'c2' } });
    expect(await g.store.get(keyOf('live'))).toEqual(live);
    expect(await g.store.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} })).toMatchObject({ done: true });
    expect((await g.store.get(keyOf('live')))!.value).toEqual(live!.value);
    await g.close();
  });

  it('at the old mark a compaction, like the sweep, leaves a session that the reset under way has lowered', async () => {
    const mark = T0 + 3 * DAY;
    const [lowered, before] = [session(T0, nameOf('a'), { reset: mark }), session(T0, nameOf('b'), { reset: mark - 1 })];
    const state = new Map<string, unknown>([[keyOf('a'), lowered], [keyOf('b'), before]]);
    const digest = `sha384:${'0'.repeat(96)}` as Digest;
    const snapshot = (at: number) =>
      buildSnapshot(
        { state, events: [], writers: { v: 0, maxWriter: 1, generation: 1, fingerprint: null } as never },
        { head: { seq: 9, hash: digest, evidenceSeq: 3, evidenceHash: digest }, setting: { alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' }, at, policyHash: digest, decisionId: 'cp_1', eventsFloor: 0, kept: null } as never,
      ).records.flatMap((r) => (r.kind === 'state' && r.key.startsWith(SESSION_PREFIX) ? [r.key] : []));
    expect(snapshot(mark)).toEqual([keyOf('a')]);
    expect(snapshot(mark + 1)).toEqual([]);
    const store = createMemoryStateStore();
    await store.commit(put([...state]));
    await sweepSessions(store, { now: mark });
    expect(await keysOf(store)).toEqual([keyOf('a')]);
  });
});

describe('SS-7: the principal keys of live sessions, checked at startup', () => {
  const both = ring(P2, [P1]);
  const three = ring(P3, [P2, P1]);
  const check = async (sessions: readonly (readonly [string, LoadedKeyRing, number])[], keys: LoadedKeyRing, more: Partial<Parameters<typeof olderSessionKey>[1]> = {}) => {
    const store = createMemoryStateStore();
    await store.commit(put(sessions.map(([person, under, at]) => [keyOf(person, under), session(at, nameOf(person, under))])));
    return olderSessionKey(store, { ring: keys, journalKeyId: 'p1', now: T0 + HOUR, ...more });
  };
  const until = (last: number): string => new Date(last + SESSION_IDLE_MS + 60_000).toISOString();

  it('names the one older key that live sessions use, and none when only ended ones do', async () => {
    expect(await check([], both)).toBeUndefined();
    expect(await check([['a', old, T0]], old)).toBeUndefined();
    expect(await check([['a', old, T0], ['b', both, T0]], both)).toBe('p1');
    expect(await check([['a', old, T0]], both, { now: ENDED - 1 })).toBe('p1');
    expect(await check([['a', old, T0]], both, { now: ENDED })).toBeUndefined();
    expect(await check([['a', old, T0]], ring(P2), { now: ENDED })).toBeUndefined();
  });

  it("refuses when their key isn't loaded, or has other bytes under its ID, retired or active, until the last of them has ended", async () => {
    const text = `MCPack: 2 sessions still need the principal key "p1", until ${until(T0 + HOUR)}. Keep it in config.keys until then.`;
    const sessions = [['a', old, T0 + HOUR], ['b', old, T0], ['c', both, T0 + 2 * HOUR]] as const;
    const otherBytes = validateRing({ active: { id: 'p1', key: new Uint8Array(randomBytes(32)) }, retired: [] }, 'principal', 'test').active;
    for (const keys of [ring(P2), ring(P2, [otherBytes])]) await expect(check(sessions, keys)).rejects.toThrow(text);
    await expect(check(sessions.slice(0, 2), ring(otherBytes))).rejects.toThrow(text);
  });

  it('refuses when they need two older keys, and names the one from before the last change', async () => {
    const sessions = [['a', old, T0], ['b', old, T0 - HOUR], ['c', both, T0 + HOUR]] as const;
    await expect(check(sessions, three, { journalKeyId: 'p2' })).rejects.toThrow(
      `MCPack: the principal key can't change again yet: 2 sessions still use "p1", from before the last change, until ${until(T0)}.`,
    );
    expect(await check(sessions, three, { journalKeyId: 'p2', now: ENDED })).toBe('p2');
  });

  it('a record that nobody can read counts as a live session of its key when that key is loaded, and refuses nothing when it is not', async () => {
    const damaged = [['a', old, T0 - 40 * DAY]] as const;
    const with1 = async (sessions: readonly (readonly [string, LoadedKeyRing, number])[], keys: LoadedKeyRing, more: Partial<Parameters<typeof olderSessionKey>[1]> = {}) => {
      const store = createMemoryStateStore();
      const entries = [...sessions, ...damaged].map(([person, under, at]) => [keyOf(person, under), session(at, nameOf(person, under), at < T0 - DAY ? { v: 9 as 0 } : {})] as const);
      await store.commit(put([...entries, [`${SESSION_PREFIX}no-key`, 'x']]));
      const unreadable: string[] = [];
      const key = await olderSessionKey(store, { ring: keys, journalKeyId: 'p2', now: T0 + HOUR, unreadable: (at) => unreadable.push(at), ...more }).catch((error: Error) => error.message);
      return { key, unreadable: unreadable.length };
    };
    // Under a loaded older key it is read, so its person is refused and not forgotten; under the active one too.
    expect(await with1([], both)).toEqual({ key: 'p1', unreadable: 2 });
    expect(await with1([], old)).toEqual({ key: undefined, unreadable: 2 });
    // A key that is lost: the start goes on, whatever else is there.
    expect(await with1([], ring(P2))).toEqual({ key: undefined, unreadable: 2 });
    expect(await with1([['b', both, T0]], ring(P3, [P2]))).toEqual({ key: 'p2', unreadable: 2 });
    // It needs an older key as a live one does: until a sweep could delete it, a day and a minute from now.
    expect((await with1([['b', both, T0]], three)).key).toBe(`MCPack: the principal key can't change again yet: 1 sessions still use "p1", from before the last change, until ${until(T0 + HOUR)}.`);
  });

  it('with a clock reset waiting, sessions count as the reset will leave them, at the time it gives', async () => {
    // The clock was 30 days ahead; the operator asked at T0 for the reset.
    const reset = { mark: T0 + 30 * DAY, to: T0 };
    const ahead = [['a', old, reset.mark - HOUR]] as const;
    await expect(check(ahead, ring(P2), { reset, now: T0 })).rejects.toThrow(`until ${until(T0)}. Keep`);
    expect(await check(ahead, ring(P2), { reset, now: ENDED })).toBeUndefined();
    expect(await check([['a', old, T0 + DAY]], ring(P2), { reset, now: T0 })).toBeUndefined();
    // One that a start has lowered before it stopped looks ended at the old mark, and isn't.
    const store = createMemoryStateStore();
    await store.commit(put([[keyOf('a'), session(T0, nameOf('a'), { reset: reset.mark })]]));
    await expect(olderSessionKey(store, { ring: ring(P2), journalKeyId: 'p1', reset, now: T0 })).rejects.toThrow('1 sessions still need the principal key "p1"');
  });
});

describe('SS-9: what a clock reset does to one record', () => {
  const mark = T0 + 3 * DAY;
  const to = T0;

  it('a session that had ended at the old mark goes, to the ms; any other keeps its names, flags and scores, and no time stays later than the request allows', () => {
    const at = (lastActivity: number, more: Partial<SessionRecord> = {}): SessionRecord => session(lastActivity, nameOf('a'), more);
    const last = mark - SESSION_IDLE_MS - 60_000;
    expect([lowerSession(at(last - 1), { mark, to }), lowerSession(at(last), { mark, to })?.lastActivity]).toEqual([null, T0]);
    const was = at(mark - HOUR, { startedAt: T0 - HOUR, scores: { risk: 0.5 }, toolsFull: true, unscreened: { a: mark, b: mark + 1, c: to + MARK_MS + 1, d: mark - HOUR + MARK_MS } });
    expect(lowerSession(was, { mark, to })).toEqual({ ...was, lastActivity: T0, unscreened: { b: to + MARK_MS, d: to + MARK_MS }, reset: mark });
    // Nothing is later than the request: only the stamp is new.
    expect(lowerSession(at(T0 - HOUR), { mark: T0 + HOUR, to })).toEqual({ ...at(T0 - HOUR), reset: T0 + HOUR });
    const lowered = lowerSession(was, { mark, to })!;
    expect(sessionEnded(lowered, mark)).toBe(true);
    expect(lowerSession(lowered, { mark, to: to + HOUR })).toBe(lowered);
    // A second request with an earlier time lowers the same record again, and drops none of its marks.
    expect(lowerSession(lowered, { mark, to: to - HOUR })).toEqual({ ...lowered, startedAt: T0 - HOUR, lastActivity: T0 - HOUR, unscreened: { b: to - HOUR + MARK_MS, d: to - HOUR + MARK_MS } });
    const quiet = { ...lowered, startedAt: T0 - 9 * HOUR, lastActivity: T0 - 2 * HOUR };
    expect(lowerSession(quiet, { mark, to: to - HOUR })).toEqual({ ...quiet, unscreened: { b: to - HOUR + MARK_MS, d: to - HOUR + MARK_MS } });
    expect(lowerSession(lowered, { mark: mark + 1, to })).toBeNull();
  });

  it('a stored answer: one collectable for more than 24 hours after the request is cut to that; an ended one the sweep left is deleted', async () => {
    const store = createMemoryStateStore();
    const hold = (resultUntil: number, more = {}) => ({ kind: 'call', status: 'completed', executions: [], resultUntil, tombstoneUntil: resultUntil + DAY, ...more });
    const holds = { late: hold(mark + HOUR), exact: hold(to + DAY), ended: hold(mark), done: hold(to + DAY, { reset: mark }), noAnswer: hold(mark + HOUR) };
    const near = { mark: to + HOUR, to };
    await store.commit(put([...Object.entries(holds).map(([id, value]) => [holdAt(id), value] as const), ...['late', 'exact', 'ended', 'done'].map((id) => [resultKeyOf(holdAt(id)), 'sealed'] as const), ['ask', 1]]));
    const guard = { key: 'ask', version: (await store.get('ask'))!.version };
    await lowerAnswers(store, ring(C1), { mark, to }, guard);
    const is = async (id: string) => (await store.get<CallHoldRecord>(holdAt(id)))!.value;
    expect(await is('late')).toEqual({ ...holds.late, resultUntil: to + DAY, reset: mark });
    for (const id of ['done', 'noAnswer', 'ended', 'exact'] as const) expect(await is(id)).toEqual(holds[id]);
    expect(await keysOf(store, 'hold-result/')).toEqual(['done', 'late'].map((id) => resultKeyOf(holdAt(id))).sort());
    // A second request with an earlier time lowers the stamped ones again; the same or a later one leaves them.
    await lowerAnswers(store, ring(C1), { mark, to: to + HOUR }, guard);
    expect((await is('late')).resultUntil).toBe(to + DAY);
    await lowerAnswers(store, ring(C1), { mark, to: to - HOUR }, guard);
    for (const id of ['late', 'done'] as const) expect(await is(id)).toEqual({ ...holds[id], resultUntil: to - HOUR + DAY, reset: mark });
    expect(await keysOf(store, 'hold-result/')).toHaveLength(2);
    // At a mark an hour ahead: the answer that can be collected for exactly 24 hours more is left as it is.
    await store.commit(put([[resultKeyOf(holdAt('exact')), 'sealed']]));
    await lowerAnswers(store, ring(C1), near, guard);
    expect([await is('exact'), (await store.get(resultKeyOf(holdAt('exact'))))!.value]).toEqual([holds.exact, 'sealed']);
  });

  it('a stored answer under a retired content key: lowered when a key change carried its hold, whether or not that key is loaded; else nobody can collect it, and it is left alone', async () => {
    const store = createMemoryStateStore();
    const hold = { kind: 'call', status: 'completed', executions: [], resultUntil: mark + HOUR, tombstoneUntil: mark + DAY };
    const ids = ['carried', 'behind', 'behind-ended'] as const;
    const was = { carried: hold, behind: hold, 'behind-ended': { ...hold, resultUntil: mark } };
    const items = { [holdAt('carried')]: { alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' } };
    const active = holdKeyOf(ring(key('c2')), 'active');
    await store.commit(put([...ids.flatMap((id) => [[holdAt(id), was[id]], [resultKeyOf(holdAt(id)), 'sealed']] as const), [active, hold], [resultKeyOf(active), 'sealed'], [CARRIED_KEY, { v: 0, items }], ['ask', 1]]));
    const guard = { key: 'ask', version: (await store.get('ask'))!.version };
    const { store: seen, batches } = watched(store);
    const lowered = { ...hold, resultUntil: to + DAY, reset: mark };
    await lowerAnswers(seen, ring(key('c2')), { mark, to }, guard);
    expect(batches.map(({ put: written }) => written)).toEqual([{ [holdAt('carried')]: lowered, [active]: lowered }]);
  });

  it("each batch expects the request's version: once another copy has processed it nothing more is written; any other refusal stops the start", async () => {
    const memory = createMemoryStateStore();
    await memory.commit(put([['ask', 1], ...Array.from({ length: 70 }, (_, i) => [keyOf(`p-${i}`), session(mark, nameOf(`p-${i}`))] as const)]));
    const guard = { key: 'ask', version: (await memory.get('ask'))!.version };
    const { store, batches } = watched(memory, async (_batch, n) => {
      if (n === 2) await memory.commit({ put: { ask: 2 } });
      return undefined;
    });
    await lowerSessions(store, { mark, to }, guard);
    expect(sizes(batches)).toEqual([64, 6]);
    let left = 0;
    for await (const [, { value }] of memory.scan(SESSION_PREFIX)) if ((value as SessionRecord).reset === undefined) left += 1;
    expect(left).toBe(6);
    // Many sessions: the operator is told before the first batch.
    const many = createMemoryStateStore();
    await many.commit(put([['ask', 1], ...Array.from({ length: 1_001 }, (_, i) => [keyOf(`p-${i}`), session(mark, nameOf(`p-${i}`))] as const)]));
    const seen: unknown[] = [];
    const told = watched(many, () => void seen.push('batch'));
    await lowerSessions(told.store, { mark, to }, { key: 'ask', version: (await many.get('ask'))!.version }, (line) => seen.push(line));
    expect(seen.slice(0, 2)).toEqual([manySessionsLine(1_001), 'batch']);
    await many.commit(put([[keyOf('p-0'), null]]));
    await lowerSessions(many, { mark: mark + 1, to: mark }, { key: 'ask', version: (await many.get('ask'))!.version }, (line) => seen.push(line));
    expect(seen.filter((line) => line !== 'batch')).toHaveLength(1);
    const change = { expect: {}, put: { x: 1 } };
    await expect(writeAtReset(watched(memory, () => ({ ok: false, conflict: 'superseded' })).store, [change], guard)).rejects.toThrow('the journal refused a batch of sessions or stored answers: superseded');
  });

  it('a batch that outlasts the durable wait is known to have ended before the next one: a lost one is made again one change at a time, and one that failed, or is not known in time, stops the start', async () => {
    const run = async (end: string | undefined, wait: ResetGuard['wait'] = (ended) => ended) => {
      const memory = createMemoryStateStore();
      await memory.commit(put([['ask', 1]]));
      const sent: number[] = [];
      let open = 0;
      // The first batch is only queued when it is answered; `end` is what becomes of it.
      const commit: StateStore['commit'] = async (batch, options) => {
        expect(open).toBe(0);
        if (sent.push(Object.keys(batch.put).length) > 1) return memory.commit(batch);
        open += 1;
        setTimeout(() => {
          open -= 1;
          if (end === undefined) void memory.commit(batch).then(() => options!.onLate!());
          else options!.onLost!(end);
        }, 20);
        return { ok: false, conflict: 'durable_timeout' };
      };
      const changes = Array.from({ length: 66 }, (_, i) => ({ expect: { [`k${i}`]: 0 }, put: { [`k${i}`]: i } }));
      const guard: ResetGuard = { key: 'ask', version: (await memory.get('ask'))!.version, wait };
      const error = await writeAtReset({ ...memory, commit }, changes, guard).then(() => undefined, (e: Error) => e.message);
      return { sent, error, made: (await keysOf(memory, 'k')).length };
    };
    expect(await run(undefined)).toEqual({ sent: [64, 2], error: undefined, made: 66 });
    expect(await run('version:k3')).toEqual({ sent: [64, ...Array<number>(64).fill(1), 2], error: undefined, made: 66 });
    expect(await run('journal_failed')).toEqual({ sent: [64], error: 'the journal failed', made: 0 });
    expect(await run('superseded')).toEqual({ sent: [64], error: 'the journal refused a batch of sessions or stored answers: superseded', made: 0 });
    // It fell with an earlier batch of this start; the request still waits.
    expect(await run('version:ask')).toEqual({ sent: [64], error: 'another copy that started at the same time wrote first', made: 0 });
    const unknown = { sent: [64], error: "the journal didn't confirm a batch of sessions or stored answers in time", made: 0 };
    expect(await run(undefined, async () => ({ ok: false, conflict: 'durable_timeout' }))).toEqual(unknown);
    // A guard that waits for nothing never takes a queued batch for written.
    const store = watched(createMemoryStateStore(), () => ({ ok: false, conflict: 'durable_timeout' })).store;
    expect(await commitAtReset(store, { put: {} }, { key: 'ask', version: 0 })).toEqual({ ok: false, conflict: 'durable_timeout' });
  });
});

describe('a real approved answer, through a clock reset', () => {
  /** The operator's request, as `mcpack journal clock-reset` leaves it. */
  const asked = async (g: JournalGate, mark: number, requestedAt: number): Promise<ResetGuard> => {
    await g.store.commit(put([[CLOCK_RESET_KEY, { v: 1, requestedAt, highWater: mark, processed: null } satisfies ClockResetRequest]]));
    return { key: CLOCK_RESET_KEY, version: (await g.store.get(CLOCK_RESET_KEY))!.version };
  };
  /** The rest of a start over the request: the gate's clock after it. */
  const performed = async (g: JournalGate): Promise<GateClock> => {
    const { clock } = g.store as unknown as { readonly clock: GateClock };
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await applyClockReset({ gate: g.gate, policyHash: null } as unknown as Assembled, { clock, config: { dir: g.home.dir } } as unknown as JournalSetup, { store: g.store } as unknown as JournalSlot);
    return clock;
  };

  it('SS-9: a start stops after lowering it, clock-reset runs again hours later, and its caller still collects it; not after its session', async () => {
    const home = await newHome();
    const keys = { content: ring(key('c1')), principal: old, request: ring(key('r1')) };
    let g = await startGate(home, { keys });
    // The clock is three days ahead when the call is held, approved and run.
    g.advance(3 * DAY);
    const mark = home.clock.t;
    const args = { invoice_id: 'inv-1', amount: 20_000, plan_handle: await g.planHandle() };
    const holdId = await g.held('issue_refund', args);
    expect(await g.decide(BOB, holdId)).toMatchObject({ ok: true });
    await g.settled();
    const before = (await g.record(holdId))!;
    expect([before.status, before.resultUntil]).toEqual(['completed', mark + DAY]);
    await g.store.commit(put([[keyOf(ALICE.userKey), session(mark, nameOf(ALICE.userKey))]]));
    const guard = await asked(g, mark, T0);
    // The first start stops after its answers, before its sessions.
    await lowerAnswers(g.store, keys.content, { mark, to: T0 }, guard);
    await g.close();
    home.clock.t = T0 + 5 * HOUR;
    g = await startGate(home, { keys });
    await asked(g, mark, home.clock.t);
    expect(g.gate.now()).toBe(mark);
    const clock = await performed(g);
    expect(clock.now()).toBe(T0 + 5 * HOUR);
    expect(await g.record(holdId)).toEqual({ ...before, resultUntil: T0 + DAY, reset: mark });
    const lowered = (await g.store.get<SessionRecord>(keyOf(ALICE.userKey)))!.value;
    expect(lowered).toMatchObject({ lastActivity: T0 + 5 * HOUR, reset: mark, tools: ['read_customer'] });
    g.advance(T0 + DAY - 1 - home.clock.t);
    expect(textOf(await g.call(ALICE, 'issue_refund', { hold_id: holdId }))).toContain('done issue_refund');
    expect(sessionEnded(lowered, clock.now())).toBe(false);
    g.advance(1);
    expect(textOf(await g.call(ALICE, 'issue_refund', { hold_id: holdId }))).not.toContain('done issue_refund');
    await g.close();
  });

  it.each(['loaded', 'not loaded'])("SS-9: a start stops after lowering the answers, then the content key changes and clock-reset runs again with an earlier time: only what can still be collected is lowered again, a dead letter's too, its old key %s; none outlives its session", async (oldKey) => {
    const home = await newHome();
    const [c2, c3, request] = [key('c2'), key('c3'), ring(key('r1'))];
    const under = (content: LoadedKeyRing): GateKeys => ({ content, principal: old, request });
    const note = { needsPlan: false, effect: 'note', sideEffects: 'once', handlerTimeoutMs: 50, deadLetter: { role: 'ops', overrideRole: 'ops-lead' }, hold: { when: [{ id: 'note.held', arg: '/text', op: 'eq', value: 'hold' }], approverRole: 'finance' } };
    const rulebook = { ...RULEBOOK, tools: { ...RULEBOOK.tools, note } } as Rulebook;
    const start = (content: LoadedKeyRing): Promise<JournalGate> => startGate(home, { keys: under(content), rulebook });
    const mark = T0 + 3 * DAY;
    home.clock.t = mark;
    let g = await start(ring(C1));
    const approved = async (): Promise<string> => {
      const id = await g.held('note', { text: 'hold' });
      expect(await g.decide(BOB, id)).toMatchObject({ ok: true });
      return id;
    };
    g.hang('note');
    const letter = await approved();
    await vi.waitFor(async () => expect((await g.record(letter))!.status).toBe('uncertain'), { timeout: 30_000 });
    await g.crash();
    // Run again after a key change, the dead letter keeps its answer under its old name; another call's is under c2.
    g = await start(ring(c2, [C1]));
    expect(await g.act(OPS, letter, { action: 'redispatch' }, ring(C1))).toMatchObject({ ok: true });
    const own = await approved();
    await g.settled();
    const answers = async (): Promise<unknown[]> =>
      Promise.all([[letter, C1], [own, c2]].map(async ([id, by]) => { const { status, resultUntil, reset } = (await g.record(id as string, ring(by as typeof C1)))!; return [status, resultUntil, reset]; }));
    expect(await answers()).toEqual([['completed', mark + DAY, undefined], ['completed', mark + DAY, undefined]]);
    await g.store.commit(put([[keyOf(ALICE.userKey), session(mark, nameOf(ALICE.userKey))]]));
    await lowerAnswers(g.store, g.keys.content, { mark, to: T0 }, await asked(g, mark, T0));
    expect(await answers()).toEqual([['completed', T0 + DAY, mark], ['completed', T0 + DAY, mark]]);
    await g.close();

    home.clock.t = T0 - HOUR;
    g = await start(ring(c3, oldKey === 'loaded' ? [c2, C1] : [c2]));
    await asked(g, mark, home.clock.t);
    expect((await performed(g)).now()).toBe(T0 - HOUR);
    expect(await answers()).toEqual([['completed', T0 - HOUR + DAY, mark], ['completed', T0 + DAY, mark]]);
    await g.close();
    // The last instant of the one that can be collected; its session is still there.
    home.clock.t = T0 - HOUR + DAY - 1;
    g = await start(ring(c3, [c2, C1]));
    const collected = async (id: string): Promise<boolean> => textOf(await g.call(ALICE, 'note', { hold_id: id })).includes('done note');
    expect([await collected(letter), await collected(own)]).toEqual([true, false]);
    expect(sessionEnded((await g.store.get<SessionRecord>(keyOf(ALICE.userKey)))!.value, home.clock.t)).toBe(false);
    g.advance(1);
    expect(await collected(letter)).toBe(false);
    await g.close();
  });
});

const TOOL: BuildToolDefinition = { name: 'read_customer', description: 'Reads a customer', inputSchema: { type: 'object', properties: {} }, handler: async () => 'Ann' };
const RULES = { version: 1, planApproverRole: 'agent', planCaps: { '*': { tools: {}, maxExpiresInSeconds: 3_600 } }, tools: { read_customer: { needsPlan: false, sideEffects: 'none' } } };
/** Every call held; with a data class, so that sessions are in use. */
const HELD_RULES = { ...RULES, tools: { read_customer: { ...RULES.tools.read_customer, effect: 'read', dataClasses: ['pii'], hold: { approvalThreshold: 0, approverRole: 'approver' } } } };

/** Served starts of one deployment on one journal, each with its own principal and content keys and system clock. */
async function deployment() {
  const { root } = await newHome();
  const k = (id: string) => ({ active: { id, key: randomBytes(32) } });
  const fixed = { request: k('r1'), requestState: k('s1'), webhook: k('w1') };
  let dir = join(root, 'served');
  let generation = 0;
  return {
    get dir() {
      return dir;
    },
    /** The journal as a process that died here leaves it: the next start opens a copy of it. */
    died() {
      execFileSync('cp', ['-pR', dir, `${dir}-after`]);
      dir = `${dir}-after`;
    },
    async start(principal: LoadedKeyRing, wall: number, { sweepMs = 0, io = {}, beside = false, engine, content = ring(C1), rules = RULES }: { readonly content?: LoadedKeyRing; readonly rules?: object; readonly sweepMs?: number; readonly io?: JournalIo; readonly beside?: boolean; readonly engine?: RiskEngine } = {}): Promise<{ readonly assembled: Assembled; readonly store: StateStore; readonly log: string[]; readonly time: { t: number }; stop(): Promise<void> }> {
      // `beside`: another copy of the same generation.
      if (!beside) generation += 1;
      const file = join(root, `manifest-${generation}.json`);
      writeFileSync(file, JSON.stringify({ mcpackManifest: 1, deployment: { id: 'over-time', generation }, hooks: engine === undefined ? {} : { riskEngine: engine.version }, rulebook: rules, tools: [manifestToolEntry(TOOL, 'local')] }), { mode: 0o600 });
      const time = { t: wall };
      const log: string[] = [];
      const entry = ({ id, key: bytes }: LoadedKeyRing['active']) => ({ id, key: bytes });
      const entries = ({ active, retired }: LoadedKeyRing) => ({ active: entry(active), retired: retired.map(entry) });
      const config: MCPackConfig = {
        roles: { agent: { tools: '*' }, approver: { tools: '*' } },
        defaultRole: 'agent',
        roleMapping: separateApproverMapping('approver'),
        keys: { ...fixed, content: entries(content), principal: entries(principal) },
        manifest: { file, hash: loadManifest(file).hash },
        journal: { dir, fsyncProbe: 'off', ...(io.raw === undefined ? {} : { durableWaitTimeoutMs: 100 }) },
        ...(engine === undefined ? {} : { riskEngine: engine }),
      };
      const assembled = await startAssembled(
        assembleEnforcing(config, {
          ...createBuildBackend([TOOL]),
          serverInfo: { name: 'over-time', version: '1' },
          holdSweepMs: sweepMs,
          journalIo: { allowTmpfsForTests: true, probe: async () => 'blocked' as const, wall: () => time.t, ...io },
          evidenceIo: { log: (line: string) => void log.push(line) },
        }),
      );
      let stopping: Promise<unknown> | undefined;
      const stop = async (): Promise<void> => void (await (stopping ??= assembled.handle.destroy()));
      stops.push(stop);
      return { assembled, store: assembled.journal!.store()!, log, time, stop };
    },
  };
}
const served = { timeout: 60_000 };

describe('served starts', () => {
  const both = ring(P2, [P1]);
  const read = async (store: StateStore, names: SessionNames, now: number): Promise<SessionRead> => {
    const found = await readSession(store, names, { now: () => now });
    if (found.kind !== 'read') throw new Error(found.problem);
    return found;
  };

  it('SS-7: a principal-key switch: refused without the old key, nothing written; then the session is read under it and moves; another switch waits', served, async () => {
    const d = await deployment();
    let copy = await d.start(old, T0);
    await copy.store.commit(put([[keyOf(ALICE.userKey), session(T0, nameOf(ALICE.userKey))], [keyOf(BOB.userKey), session(T0 + HOUR, nameOf(BOB.userKey))]]));
    await copy.stop();
    const bytes = readFileSync(join(d.dir, 'journal'));
    const end = (at: number): string => new Date(sessionEndsAt({ lastActivity: at })).toISOString();
    await expect(d.start(ring(P2), T0 + 2 * HOUR)).rejects.toThrow(`MCPack: 2 sessions still need the principal key "p1", until ${end(T0 + HOUR)}. Keep it in config.keys until then.`);
    // The refused start wrote nothing, a key switch least of all.
    expect(readFileSync(join(d.dir, 'journal')).equals(bytes)).toBe(true);

    copy = await d.start(both, T0 + 2 * HOUR);
    const names = sessionNames(both, ALICE.userKey, 'p1');
    const found = await read(copy.store, names, T0 + 2 * HOUR);
    expect(found.record).toMatchObject({ tools: ['read_customer'], keyCheck: P1.checkValue });
    expect(await copy.store.commit({ expect: found.versions, put: joinSession(found, { tool: 'send', classes: [] }).put })).toEqual({ ok: true });
    expect(await keysOf(copy.store)).toEqual([names.active.key, keyOf(BOB.userKey)].sort());
    await copy.stop();

    const third = ring(P3, [P2, P1]);
    await expect(d.start(third, T0 + 3 * HOUR)).rejects.toThrow(`MCPack: the principal key can't change again yet: 1 sessions still use "p1", from before the last change, until ${end(T0 + HOUR)}.`);
    // The operator waits until the time it names, and a ms.
    copy = await d.start(third, sessionEndsAt({ lastActivity: T0 + HOUR }) + 1);
    expect((await read(copy.store, sessionNames(third, ALICE.userKey, 'p2'), copy.time.t)).record).toMatchObject({ tools: ['read_customer', 'send'] });
    await copy.stop();
  });

  it("SS-7: after a principal-key switch a served call still sees its person's session, and moves it", served, async () => {
    const seen: (readonly string[])[] = [];
    const engine = {
      name: 'watcher', version: '1', evaluateResponse: () => ({ scores: { pii: 1 }, rulesFired: [] }),
      evaluateCall: (ctx: CallContext) => (seen.push(ctx.session!.tools), { outcome: 'allow', scores: {}, rulesFired: [] }),
    } as unknown as RiskEngine;
    const d = await deployment();
    const start = async (principal: LoadedKeyRing, wall: number) => {
      const copy = await d.start(principal, wall, { engine });
      const caller = copy.assembled.stdioPrincipal!;
      await copy.assembled.gate.callTool(caller, 'read_customer', {}, new AbortController().signal);
      const found = [await keysOf(copy.store), sessionNames(principal, caller.userKey).active.key];
      await copy.stop();
      return found;
    };
    for (const [principal, wall] of [[old, T0], [both, T0 + HOUR]] as const) {
      const [found, active] = await start(principal, wall);
      expect(found).toEqual([active]);
    }
    expect(seen).toEqual([[], ['read_customer']]);
  });

  it('SS-9: mcpack journal clock-reset after a jump of 30 days, with a key switch at the same start: the refusal ends when it says', served, async () => {
    const d = await deployment();
    let copy = await d.start(old, T0);
    const mark = T0 + 30 * DAY;
    // More than 1,000 sessions, so the operator is told that the reset may take a while.
    const early = Array.from({ length: 1_000 }, (_, i) => [keyOf(`early-${i}`), session(T0, nameOf(`early-${i}`))] as const);
    for (let i = 0; i < early.length; i += 200) expect(await copy.store.commit(put(early.slice(i, i + 200)))).toEqual({ ok: true });
    copy.time.t = mark;
    await copy.store.commit(put([[keyOf('late'), session(mark, nameOf('late'))]]));
    await copy.stop();
    const out = { write: () => true };
    expect(await runMcpackCli(['journal', 'clock-reset', d.dir, '--yes'], { stdout: out, stderr: out, now: () => T0 + HOUR })).toBe(0);
    const until = sessionEndsAt({ lastActivity: T0 + HOUR });
    await expect(d.start(ring(P2), T0 + HOUR)).rejects.toThrow(`MCPack: 1 sessions still need the principal key "p1", until ${new Date(until).toISOString()}.`);

    copy = await d.start(old, T0 + HOUR);
    expect(copy.log.filter((line) => /clock reset(:| lowers)/.test(line))).toEqual([manySessionsLine(1_001), expect.stringMatching(/^MCPack: clock reset:/)]);
    expect(copy.assembled.gate.now()).toBe(T0 + HOUR);
    expect(await keysOf(copy.store)).toEqual([keyOf('late')]);
    expect((await copy.store.get<SessionRecord>(keyOf('late')))!.value).toMatchObject({ startedAt: T0 + HOUR, lastActivity: T0 + HOUR, reset: mark });
    expect((await copy.store.get<ClockResetRequest>(CLOCK_RESET_KEY))!.value.processed).not.toBeNull();
    await copy.stop();
    copy = await d.start(ring(P2), until + 1);
    await copy.stop();
  });

  it.each(['before the reset', 'at the start that performs it'])('SS-9: an approved answer stored while the clock ran ahead, and the content key changed %s: the reset is performed, and the answer, which nobody can collect, is left alone', served, async (when) => {
    const d = await deployment();
    const mark = T0 + DAY;
    let copy = await d.start(old, mark, { rules: HELD_RULES });
    const call = (args: Record<string, unknown>) => copy.assembled.gate.callTool(copy.assembled.stdioPrincipal!, 'read_customer', args, new AbortController().signal);
    const holdId = json(await call({}))['hold_id'] as string;
    const { approvals } = copy.assembled.handle;
    const { statementDigest } = (await approvals.get(separateApprover(), holdId))!;
    expect(await approvals.decide(separateApprover(), holdId, { decision: 'approve', statementDigest })).toMatchObject({ ok: true });
    await vi.waitFor(async () => expect(textOf(await call({ hold_id: holdId }))).toContain('Ann'), { timeout: 30_000 });
    const hold = async () => (await copy.store.get<CallHoldRecord>(holdAt(holdId), { fresh: true }))!.value;
    const was = await hold();
    expect(was).toMatchObject({ status: 'completed', resultUntil: mark + DAY });
    await copy.stop();
    const after = { rules: HELD_RULES, content: ring(key('c2'), [C1]) };
    if (when === 'before the reset') await (await d.start(old, mark, after)).stop();
    const out = { write: () => true };
    const mcpack = (command: string, ...more: string[]) => runMcpackCli(['journal', command, d.dir, ...more], { stdout: out, stderr: out, now: () => T0 });
    expect(await mcpack('clock-reset', '--yes')).toBe(0);

    copy = await d.start(old, T0 + HOUR, after);
    expect(copy.assembled.gate.now()).toBe(T0 + HOUR);
    expect((await copy.store.get<ClockResetRequest>(CLOCK_RESET_KEY))!.value.processed).toMatchObject({ at: T0 + HOUR });
    expect(await hold()).toEqual(was);
    expect(textOf(await call({ hold_id: holdId }))).not.toContain('Ann');
    const [person] = await keysOf(copy.store);
    expect((await copy.store.get<SessionRecord>(person!))!.value).toMatchObject({ tools: ['read_customer'], lastActivity: T0, reset: mark });
    expect(json(await call({}))['status']).toBe('held');
    await copy.stop();
    expect(await mcpack('verify')).toBe(0);
  });

  /** A disk on which the write of the clock reset's record, or the flush after it, waits for `until`. */
  function stalling(op: 'write' | 'fsync', until: Promise<unknown>) {
    let reached!: () => void;
    const stalled = new Promise<void>((resolve) => (reached = resolve));
    let waits = false;
    const raw: JournalIo['raw'] = {
      ...nodeRawFs,
      write: async (fd, buffer, offset, length, position) => {
        if (Buffer.from(buffer.buffer, buffer.byteOffset + offset, length).includes('"event":"reset"')) {
          waits = true;
          if (op === 'write') {
            reached();
            await until;
          }
        }
        return nodeRawFs.write(fd, buffer, offset, length, position);
      },
      fsync: async (fd) => {
        if (waits && op === 'fsync') {
          reached();
          await until;
        }
        return nodeRawFs.fsync(fd);
      },
    };
    return { raw, stalled };
  }
  /** A person's session three days ahead, and the operator's request at T0. */
  async function aheadWithRequest() {
    const d = await deployment();
    const copy = await d.start(old, T0);
    const mark = T0 + 3 * DAY;
    copy.time.t = mark;
    const was = session(mark, nameOf(ALICE.userKey), { tools: ['export_all', 'read_customer'], classes: ['pii', 'secret'] });
    await copy.store.commit(put([[keyOf(ALICE.userKey), was]]));
    await copy.stop();
    const out = { write: () => true };
    expect(await runMcpackCli(['journal', 'clock-reset', d.dir, '--yes'], { stdout: out, stderr: out, now: () => T0 })).toBe(0);
    return { d, mark, was };
  }

  it('SS-9: a start whose clock reset waits for the disk serves nothing before it has landed; then the time is lowered and the session whole', served, async () => {
    const { d, mark, was } = await aheadWithRequest();
    let release!: () => void;
    const { raw, stalled } = stalling('fsync', new Promise<void>((resolve) => (release = resolve)));
    let up = false;
    const starting = d.start(old, T0, { io: { raw } }).finally(() => (up = true));
    await stalled;
    // Five times the durable wait: the batch has been answered `durable_timeout` long ago.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(up).toBe(false);
    release();
    const copy = await starting;
    expect(copy.assembled.gate.now()).toBe(T0);
    expect(copy.log.filter((line) => line.startsWith('MCPack: clock reset:'))).toHaveLength(1);
    expect((await read(copy.store, nameOf(ALICE.userKey), T0)).record).toEqual({ ...was, startedAt: T0, lastActivity: T0, reset: mark });
    await copy.stop();
  });

  it('SS-9: a disk that never answers the clock reset: the start refuses, and the next one goes on where it stopped', served, async () => {
    const { d, mark, was } = await aheadWithRequest();
    const { raw, stalled } = stalling('write', new Promise(() => undefined));
    const starting = d.start(old, T0, { io: { raw, clockResetWaitMs: 300 } });
    await expect(starting).rejects.toThrow(clockResetRefusal(d.dir, "couldn't be recorded (the journal didn't confirm it in time)"));
    await stalled;
    d.died();
    const copy = await d.start(old, T0 + HOUR);
    expect((await copy.store.get<ClockResetRequest>(CLOCK_RESET_KEY))!.value.processed).toMatchObject({ at: T0 + HOUR });
    expect((await copy.store.get<SessionRecord>(keyOf(ALICE.userKey)))!.value).toEqual({ ...was, startedAt: T0, lastActivity: T0, reset: mark });
    await copy.stop();
  });

  it("SS-9: all batches of one clock reset share one time to wait: a disk that is late with each of them ends the start, and the next one goes on", served, async () => {
    const d = await deployment();
    const mark = T0 + 3 * DAY;
    const copy = await d.start(old, mark);
    const many = Array.from({ length: 640 }, (_, i) => [keyOf(`p-${i}`), session(mark, nameOf(`p-${i}`))] as const);
    for (let i = 0; i < many.length; i += 200) expect(await copy.store.commit(put(many.slice(i, i + 200)))).toEqual({ ok: true });
    await copy.store.commit({ put: { [CLOCK_RESET_KEY]: { v: 1, requestedAt: T0, highWater: mark, processed: null } } });
    copy.time.t = T0;
    // Ten batches, each on disk 100 ms after it was answered `durable_timeout`; the reset waits 500 ms in all.
    const commit = copy.store.commit.bind(copy.store);
    let slowed = 0;
    const late = vi.spyOn(copy.store, 'commit').mockImplementation(async (batch, options) => {
      const { onLate, onLost } = options ?? {};
      // The copy commits in the background too (a duty, the drain's position): only the reset's batches are asked how they end.
      if (onLate === undefined || onLost === undefined) return commit(batch, options);
      slowed += 1;
      const done = await commit(batch);
      setTimeout(() => (done.ok ? onLate() : onLost(done.conflict)), 100);
      return { ok: false, conflict: 'durable_timeout' };
    });
    const journal = copy.assembled.journal!;
    const reset = (ms: number) => applyClockReset(copy.assembled, { ...journal, io: { ...journal.io, clockResetWaitMs: ms } }, { store: journal.store()! });
    await expect(reset(500)).rejects.toThrow("the journal didn't confirm a batch of sessions or stored answers in time");
    expect(slowed).toBeGreaterThan(0);
    expect(slowed).toBeLessThan(10);
    late.mockRestore();
    await reset(60_000);
    for await (const [, { value }] of copy.store.scan(SESSION_PREFIX)) expect(value).toMatchObject({ lastActivity: T0, reset: mark });
    expect((await copy.store.get<ClockResetRequest>(CLOCK_RESET_KEY))!.value.processed).toMatchObject({ at: T0 });
    await copy.stop();
  });

  it('SS-7: a start refused for a missing key has written nothing, so no serving copy learns of it', served, async () => {
    const d = await deployment();
    let copy = await d.start(old, T0);
    await copy.store.commit(put([[keyOf(ALICE.userKey), session(T0, nameOf(ALICE.userKey))]]));
    await copy.stop();
    copy = await d.start(both, T0 + HOUR);
    await copy.stop();
    const bytes = readFileSync(join(d.dir, 'journal'));
    await expect(d.start(ring(P2), T0 + 2 * HOUR)).rejects.toThrow('MCPack: 1 sessions still need the principal key "p1"');
    expect(readFileSync(join(d.dir, 'journal')).equals(bytes)).toBe(true);
  });

  it("SS-7: the sweep duty deletes what has ended, on the gate's timer and under its fence", served, async () => {
    const d = await deployment();
    const copy = await d.start(old, T0, { sweepMs: 20 });
    const commits = vi.spyOn(copy.store, 'commit');
    // Ended when written: were the clock moved on instead, the daily compaction could drop it first.
    await copy.store.commit(put([[keyOf('a'), session(T0 - 25 * HOUR, nameOf('a'))], [keyOf('b'), session(T0, nameOf('b'))]]));
    await vi.waitFor(async () => expect(await keysOf(copy.store)).toEqual([keyOf('b')]), { timeout: 30_000, interval: 20 });
    const deletion = commits.mock.calls.map(([batch]) => batch).find((batch) => batch.put?.[keyOf('a')] === null);
    expect(Object.keys(deletion!.expect!)).toEqual([expect.stringMatching(/sweep/), keyOf('a')]);
    await copy.stop();
  });

  it('SS-7: a record that nobody can read: a line at startup, and the sweep duty deletes it a day and a minute later, not a compaction', served, async () => {
    const d = await deployment();
    const lines = (log: readonly string[]): string[] => log.filter((line) => line.includes("can't be read"));
    let copy = await d.start(old, T0);
    await copy.store.commit(put([[keyOf('a'), { ...session(T0, nameOf('a')), v: 9 }], [keyOf('b'), session(T0 + 30 * HOUR, nameOf('b'))]]));
    expect(lines(copy.log)).toEqual([]);
    await copy.stop();
    copy = await d.start(old, T0 + HOUR, { sweepMs: 20 });
    expect(lines(copy.log)).toEqual([unreadableSessionsLine(1)]);
    const sweeps = async (): Promise<void> => {
      const { sweeps: before } = copy.assembled.gate.holdMetrics();
      await vi.waitFor(() => expect(copy.assembled.gate.holdMetrics().sweeps).toBeGreaterThan(before + 1), { timeout: 30_000, interval: 10 });
    };
    await sweeps();
    copy.time.t = T0 + HOUR + SESSION_IDLE_MS;
    await sweeps();
    expect(await copy.assembled.journal!.store()!.compact({ eventsFloor: 0, checkpoints: false, anchoredSeq: null, fence: {} })).toMatchObject({ done: true });
    await sweeps();
    expect(await keysOf(copy.store)).toEqual([keyOf('a'), keyOf('b')].sort());
    copy.time.t += 60_001;
    await vi.waitFor(async () => expect(await keysOf(copy.store)).toEqual([keyOf('b')]), { timeout: 30_000, interval: 20 });
    expect(lines(copy.log)).toEqual([unreadableSessionsLine(1)]);
    // The principal key is lost, with a damaged record under it: the start goes on and says so.
    await copy.store.commit(put([[keyOf('a'), 'damaged'], [keyOf('b'), null]]));
    await copy.stop();
    copy = await d.start(ring(P2), copy.time.t);
    expect(lines(copy.log)).toEqual([unreadableSessionsLine(1, 1)]);
    await copy.stop();
  });

  it('SS-7: one damaged record gives one line, whether the start, the sweep or a call meets it first, and however often', served, async () => {
    const engine = { name: 'detector', version: '1', evaluateCall: () => ({ outcome: 'allow', scores: {}, rulesFired: [] }), evaluateResponse: () => ({ scores: {}, rulesFired: [] }) } as unknown as RiskEngine;
    const lines = (log: readonly string[]): string[] => log.filter((line) => /session|answer/.test(line));
    const d = await deployment();
    // First met by a call: this copy doesn't sweep yet.
    let copy = await d.start(old, T0, { engine });
    const { gate, stdioPrincipal } = copy.assembled;
    const call = async (at = copy): Promise<string> => textOf(await at.assembled.gate.callTool(stdioPrincipal, 'read_customer', {}, new AbortController().signal));
    expect(await call()).toContain('Ann');
    await copy.store.commit(put([[keyOf(stdioPrincipal!.userKey), 'damaged']]));
    for (let i = 0; i < 3; i += 1) expect(await call()).toContain('Refused.');
    expect(lines(copy.log)).toEqual([unreadableSessionsLine(1)]);
    expect(gate.responseMetrics!()).toMatchObject({ checked: 1 });
    await copy.stop();
    // Told at the start; then met by calls and by many sweeps.
    copy = await d.start(old, T0 + HOUR, { engine, sweepMs: 20 });
    for (let i = 0; i < 3; i += 1) {
      expect(await call()).toContain('Refused.');
      const { sweeps } = copy.assembled.gate.holdMetrics();
      await vi.waitFor(() => expect(copy.assembled.gate.holdMetrics().sweeps).toBeGreaterThan(sweeps + 1), { timeout: 30_000, interval: 10 });
    }
    expect(lines(copy.log)).toEqual([unreadableSessionsLine(1)]);
    await copy.stop();
  });

  it('without a session in the journal a clock reset changes no stored answer: today\'s records, and no others', served, async () => {
    const d = await deployment();
    const copy = await d.start(old, T0);
    const mark = T0 + 3 * DAY;
    copy.time.t = mark;
    const hold = { kind: 'call', status: 'completed', executions: [], resultUntil: mark + HOUR, tombstoneUntil: mark + DAY };
    await copy.store.commit(put([[holdAt('x'), hold], [resultKeyOf(holdAt('x')), 'sealed'], [CLOCK_RESET_KEY, { v: 1, requestedAt: T0, highWater: mark, processed: null }]]));
    const commits = vi.spyOn(copy.store, 'commit');
    await copy.assembled.gate.expireAtMark({ mark, to: T0, guard: { key: CLOCK_RESET_KEY, version: (await copy.store.get(CLOCK_RESET_KEY))!.version } });
    expect(commits).not.toHaveBeenCalled();
    expect((await copy.store.get(holdAt('x')))!.value).toEqual(hold);
    await copy.stop();
  });
});

describe('two copies reset one journal at once', () => {
  // The other copy holds the write lock with its first batch of 64 at a disk that doesn't answer, and stops after it. `later`: how long
  // after this copy's first batch was answered `durable_timeout` (its durable wait is 100 ms) the disk answers again.
  it.each([
    ['answers', 50],
    ['answers', 500],
    ['sessions', 50],
    ['sessions', 500],
  ] as const)('SS-9: what only a lost batch of %s would have lowered is lowered all the same; the disk is back %i ms after a batch timed out', served, async (what, later) => {
    const d = await deployment();
    const table = lockTable();
    const mark = T0 + 3 * DAY;
    let release!: () => void;
    let reached!: () => void;
    const back = new Promise<void>((resolve) => (release = resolve));
    const atDisk = new Promise<void>((resolve) => (reached = resolve));
    const write: (typeof nodeRawFs)['write'] = async (fd, buffer, offset, length, position) => {
      if (Buffer.from(buffer.buffer, buffer.byteOffset + offset, length).includes(`"reset":${mark}`)) {
        reached();
        await back;
      }
      return nodeRawFs.write(fd, buffer, offset, length, position);
    };
    const copy = await d.start(old, mark, { io: { raw: nodeRawFs, locks: table.provider() } });
    const other = await d.start(old, mark, { io: { raw: { ...nodeRawFs, write }, locks: table.provider() }, beside: true });
    const ids = Array.from({ length: 150 }, (_, i) => `p-${i}`);
    const hold = { kind: 'call', status: 'completed', executions: [], resultUntil: mark + HOUR, tombstoneUntil: mark + 40 * DAY };
    const entries = ids.flatMap((id): [string, unknown][] => (what === 'sessions' ? [[keyOf(id), session(mark, nameOf(id))]] : [[holdAt(id), hold], [resultKeyOf(holdAt(id)), 'sealed']]));
    const request: ClockResetRequest = { v: 1, requestedAt: T0, highWater: mark, processed: null };
    // Queued or not, each is in this copy's view; the last one lands after them all.
    void copy.store.commit(put([[keyOf('last'), session(mark, nameOf('last'))], ...entries]));
    await vi.waitFor(async () => expect((await other.store.get(keyOf('last'), { fresh: true })) !== undefined).toBe(true), { timeout: 30_000 });
    void copy.store.commit({ put: { [CLOCK_RESET_KEY]: request } });
    await vi.waitFor(async () => expect((await other.store.get(CLOCK_RESET_KEY, { fresh: true })) !== undefined).toBe(true), { timeout: 30_000 });
    copy.time.t = other.time.t = T0;

    const guard = { key: CLOCK_RESET_KEY, version: (await other.store.get(CLOCK_RESET_KEY))!.version };
    const one = watched(other.store, (_batch, n) => (n === 1 ? undefined : new Promise(() => undefined))).store;
    const stops = what === 'sessions' ? lowerSessions(one, { mark, to: T0 }, guard) : lowerAnswers(one, ring(C1), { mark, to: T0 }, guard);
    void stops.catch(() => undefined);
    await atDisk;
    const commit = copy.store.commit.bind(copy.store);
    vi.spyOn(copy.store, 'commit').mockImplementation(async (batch, options) => {
      const done = await commit(batch, options);
      if (!done.ok && done.conflict === 'durable_timeout') setTimeout(release, later);
      return done;
    });
    const journal = copy.assembled.journal!;
    await applyClockReset(copy.assembled, journal, { store: journal.store()! });
    expect((await copy.store.get<ClockResetRequest>(CLOCK_RESET_KEY))!.value.processed).toMatchObject({ at: T0 });
    expect(copy.assembled.gate.now()).toBe(T0);
    const left: string[] = [];
    for await (const [at, { value }] of copy.store.scan(SESSION_PREFIX)) if ((value as SessionRecord).lastActivity !== T0) left.push(at);
    for await (const [at, { value }] of copy.store.scan('hold/')) if ((value as CallHoldRecord).resultUntil !== T0 + DAY) left.push(at);
    expect(left).toEqual([]);
  });

  it('SS-9: whatever one of them has lowered, the other leaves', async () => {
    const mark = T0 + 3 * DAY;
    const store = createMemoryStateStore({ clock: createGateClock({ wall: () => mark }) });
    const persons = Array.from({ length: 100 }, (_, i) => `p-${i}`);
    await store.commit(put([['ask', 1], ...persons.map((person, i) => [keyOf(person), session(mark - i * HOUR, nameOf(person))] as const)]));
    const guard = { key: 'ask', version: (await store.get('ask'))!.version };
    await Promise.all([lowerSessions(store, { mark, to: T0 }, guard), lowerSessions(store, { mark, to: T0 }, guard)]);
    const all: SessionRecord[] = [];
    for await (const [, { value }] of store.scan(SESSION_PREFIX)) all.push(value as SessionRecord);
    // Those last active in the 24 hours and a minute before the old mark: hours 0 to 24.
    expect(all).toHaveLength(25);
    expect(all.every((r) => r.reset === mark && r.lastActivity === T0)).toBe(true);
  });
});
