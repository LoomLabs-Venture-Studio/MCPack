/**
 * SS-9 as a model (21C contracts §6.4): a clock reset lowers sessions and stored answers. 10,000 seeded cases run the
 * real steps (`applyClockReset`, the gate's `expireAtMark`) on the memory store: starts that stop before any one of
 * their batches, `clock-reset` run again with a later or an earlier time, a start after the system clock passed the old mark, two copies at once.
 */
import { afterAll, expect, it, vi } from 'vitest';
import { createBuildBackend } from '../src/backend.js';
import { SESSION_IDLE_MS } from '../src/contracts.js';
import { MCPackEngine } from '../src/core.js';
import { createGate } from '../src/gate.js';
import { resultKeyOf } from '../src/holds/hold-store.js';
import { CLOCK_RESET_KEY } from '../src/journal/file-store.js';
import type { ClockResetRequest } from '../src/journal/file-store.js';
import { snapshotRoleConfig } from '../src/roles.js';
import { applyClockReset } from '../src/serve.js';
import type { Assembled, JournalSetup, JournalSlot } from '../src/serve.js';
import { sweepSessions } from '../src/session/over-time.js';
import { MARK_MS, MARK_SLACK_MS, sessionEnded, sessionEndsAt } from '../src/session/record.js';
import type { SessionRecord } from '../src/session/record.js';
import { SESSION_PREFIX } from '../src/session/store.js';
import { createGateClock, createMemoryStateStore } from '../src/state/memory-store.js';
import type { CommitBatch, StateStore } from '../src/state/store.js';
import { key, ring } from './support/journal-gate.js';

const CASES = 10_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const ASKED = Date.UTC(2026, 11, 9, 12);

/** mulberry32: a seeded generator, so that a failing case is found again by its number. */
function random(seed: number) {
  let a = seed;
  const next = (): number => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const between = (low: number, high: number): number => low + Math.floor(next() * (high - low + 1));
  return { between, chance: (p: number): boolean => next() < p, one: <T>(of: readonly T[]): T => of[between(0, of.length - 1)]! };
}

interface Hold {
  readonly kind: 'call';
  readonly status: 'completed';
  readonly executions: readonly [];
  readonly resultUntil: number;
  readonly tombstoneUntil: number;
  readonly reset?: number;
}

/** One gate for every case: it reads and writes `current`. */
let current: StateStore;
const swapped: StateStore = {
  durability: 'memory',
  sharing: 'process',
  open: () => current.open(),
  get: (key, options) => current.get(key, options),
  getMany: (keys, options) => current.getMany(keys, options),
  commit: (batch, options) => current.commit(batch, options),
  scan: (prefix, options) => current.scan(prefix, options),
  close: () => current.close(),
};
const CONTENT = ring(key('c1'));
const built = createBuildBackend([{ name: 'ping', description: 'Ping', inputSchema: { type: 'object' }, handler: async () => 'pong' }]);
const roles = snapshotRoleConfig({ agent: { tools: '*' } }, ['ping'], { mode: 'enforce', allowAll: false });
const engine = new MCPackEngine(built.toolDefinitions, { roles });
const gate = createGate({
  mode: 'enforce',
  engine,
  roles,
  roleOf: () => 'agent',
  backend: built.backend,
  toolNames: new Set(['ping']),
  serverInfo: { name: 'reset-model', version: '0.0.0' },
  schemas: new Map(built.toolDefinitions.map((t) => [t.name, t.inputSchema])),
  store: swapped,
  contentKey: () => CONTENT,
});
afterAll(() => {
  gate.destroy();
  engine.destroy();
});

/** One start's clock reset at system time `wall`; it stops for good before its `stopBefore`th batch. Whether it finished. */
async function start(store: StateStore, mark: number, wall: number, stopBefore = Number.POSITIVE_INFINITY, copies = 1): Promise<{ readonly finished: boolean; readonly batches: number }> {
  let batches = 0;
  current = {
    ...store,
    commit: (batch: CommitBatch) => {
      if (batches >= stopBefore) throw new Error('stopped');
      batches += 1;
      return store.commit(batch);
    },
  };
  const one = (): Promise<void> => {
    let reading = mark;
    const clock = createGateClock({ wall: () => reading });
    reading = wall;
    clock.now();
    return applyClockReset({ gate, policyHash: null } as unknown as Assembled, { clock, config: { dir: '/model' } } as unknown as JournalSetup, { store: current } as unknown as JournalSlot);
  };
  const ends = await Promise.allSettled(Array.from({ length: copies }, one));
  return { finished: ends.every((end) => end.status === 'fulfilled'), batches };
}

const CHECK = 'A'.repeat(22);
const sessionKey = (i: number): string => `${SESSION_PREFIX}hmac-sha384:p1:${String(i).padStart(96, '0')}`;
const holdKey = (i: number, j: number): string => `hold/hmac-sha384:c1:h${i}-${j}`;

/** Persons' sessions and stored answers as the gate would have written them until `mark`: the clock jumped ahead some time after `ASKED`. */
function people(r: ReturnType<typeof random>, mark: number): Record<string, unknown> {
  const put: Record<string, unknown> = {};
  const persons = r.chance(0.03) ? r.between(65, 140) : r.between(1, 5);
  for (let i = 0; i < persons; i += 1) {
    const lastActivity = r.one([
      () => r.between(ASKED - 30 * HOUR, ASKED),
      () => r.between(Math.min(ASKED, mark), mark),
      () => mark - r.between(0, 30 * HOUR),
      // The very end of a session at the old mark, and one ms to each side.
      () => mark - SESSION_IDLE_MS - MINUTE + r.between(-1, 1),
      () => ASKED + r.between(-1, 1),
    ])();
    put[sessionKey(i)] = {
      v: 0, keyCheck: CHECK, startedAt: lastActivity - r.between(0, 3 * DAY), lastActivity,
      scores: { risk: 0.5 }, scoresFull: false, tools: [`tool_${i}`], toolsFull: r.chance(0.2), classes: ['pii'], classesFull: false,
      unscreened: r.chance(0.5) ? { response_error: lastActivity + MARK_MS + MARK_SLACK_MS - r.between(0, 3 * DAY), response_timeout: r.one([mark, mark + 1, ASKED + MARK_MS + 1, lastActivity + MARK_MS + MARK_SLACK_MS]) } : {},
      ...(r.chance(0.1) ? { reset: mark - DAY } : {}),
    } satisfies SessionRecord;
    for (let j = r.between(0, 2); j > 0; j -= 1) {
      // The settlement that stores an answer joins the session at the same instant; the stored activity may be a minute behind.
      const resultUntil = lastActivity + r.one([MINUTE, 0, -r.between(0, 25 * HOUR)]) + DAY;
      put[holdKey(i, j)] = { kind: 'call', status: 'completed', executions: [], resultUntil, tombstoneUntil: resultUntil + r.between(0, 2 * DAY) } satisfies Hold;
      if (resultUntil > mark || r.chance(0.5)) put[resultKeyOf(holdKey(i, j))] = { sealed: `answer ${i}-${j}` };
    }
  }
  return put;
}

async function stateOf(store: StateStore): Promise<Map<string, unknown>> {
  const all = new Map<string, unknown>();
  for await (const [key, { value }] of store.scan('')) if (/^(session|hold)/.test(key)) all.set(key, value);
  return all;
}

it('SS-9: what had ended stays ended, everything else is lowered, and no answer outlives its session, wherever a start stops', { timeout: 300_000 }, async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const seen = { stopped: 0, twice: 0, askedAgain: 0, askedEarlier: 0, passed: 0, aDay: 0, lowered: 0, deleted: 0, answers: 0, manyBatches: 0 };
  for (let n = 1; n <= CASES; n += 1) {
    const r = random(n);
    const jump = r.one([() => r.between(6_000, DAY), () => DAY + r.between(-2 * MINUTE, 2 * MINUTE), () => r.between(DAY, 60 * DAY)])();
    const mark = ASKED + jump;
    const put = people(r, mark);
    const fresh = async (): Promise<StateStore> => {
      const store = createMemoryStateStore({ clock: createGateClock({ wall: () => mark }) });
      expect(await store.commit({ put: { ...put, [CLOCK_RESET_KEY]: { v: 1, requestedAt: ASKED, highWater: mark, processed: null } satisfies ClockResetRequest } })).toEqual({ ok: true });
      return store;
    };
    // The same journal, reset by one start that nothing stops.
    const calm = await fresh();
    const whole = await start(calm, mark, ASKED);
    expect(whole.finished, `case ${n}`).toBe(true);

    const store = await fresh();
    const asks = [ASKED];
    let wall = ASKED;
    let highest = mark;
    for (let stops = r.between(0, 3); stops > 0; stops -= 1) {
      const { finished } = await start(store, highest, wall, r.between(0, whole.batches));
      // What this start wrote carries its time: the next one's high-water mark.
      highest = Math.max(highest, wall);
      if (finished) break;
      seen.stopped += 1;
      wall += r.one([0, r.between(0, HOUR), r.between(0, 30 * HOUR)]);
      // The operator found that the system clock was still wrong when `clock-reset` ran, by up to 30 days.
      const earlier = r.chance(0.3);
      if (earlier) wall = Math.min(...asks) - r.one([() => r.between(1, 2 * MINUTE), () => r.between(0, 12 * HOUR), () => r.between(0, 30 * DAY)])();
      if (earlier || (wall < highest && r.chance(0.5))) {
        // `mcpack journal clock-reset` again: a new request.
        const asked = wall;
        asks.push(asked);
        seen.askedAgain += 1;
        if (earlier) seen.askedEarlier += 1;
        expect(await store.commit({ put: { [CLOCK_RESET_KEY]: { v: 1, requestedAt: asked, highWater: highest, processed: null } satisfies ClockResetRequest } })).toEqual({ ok: true });
      }
    }
    const copies = r.chance(0.2) ? 2 : 1;
    if (copies === 2) seen.twice += 1;
    expect((await start(store, highest, wall, undefined, copies)).finished, `case ${n}`).toBe(true);
    const request = (await store.get<ClockResetRequest>(CLOCK_RESET_KEY))!.value;
    expect(request.processed, `case ${n}`).not.toBeNull();
    highest = Math.max(highest, wall);
    const now = request.processed!.at;
    if (highest > mark) seen.passed += 1;
    if (jump > DAY) seen.aDay += 1;
    if (whole.batches > 3) seen.manyBatches += 1;

    const [low, last] = [Math.min(...asks), asks.at(-1)!];
    const after = await stateOf(store);
    // A crash after any batch changes nothing: the same request ends in the same state.
    if (asks.length === 1 && highest === mark) expect([...after].sort(), `case ${n}`).toEqual([...(await stateOf(calm))].sort());

    for (const [key, value] of Object.entries(put)) {
      const what = `case ${n}, ${key}`;
      if (key.startsWith(SESSION_PREFIX)) {
        const was = value as SessionRecord;
        const is = after.get(key) as SessionRecord | undefined;
        if (sessionEnded(was, mark)) {
          expect(is, what).toBeUndefined();
          seen.deleted += 1;
          continue;
        }
        if (is === undefined) {
          // Only a system clock that passed the old mark ends more: that is real time.
          expect(sessionEnded({ lastActivity: Math.min(was.lastActivity, low) }, highest) && highest > mark, `${what}: ${JSON.stringify({ last: was.lastActivity - ASKED, jump, asks: asks.map((at) => at - ASKED), highest: highest - ASKED })}`).toBe(true);
          continue;
        }
        seen.lowered += 1;
        const { startedAt, lastActivity, unscreened, reset, ...rest } = is;
        expect(was, what).toMatchObject(rest);
        expect(reset, what).toBeGreaterThanOrEqual(mark);
        expect(startedAt <= lastActivity && lastActivity <= last && lastActivity >= Math.min(was.lastActivity, low), what).toBe(true);
        for (const [reason, until] of Object.entries(was.unscreened)) {
          if (until <= mark) expect(unscreened[reason], what).toBeUndefined();
          else if (highest === mark) expect(unscreened[reason], what).toBeGreaterThanOrEqual(Math.min(until, low + MARK_MS));
          expect(unscreened[reason] ?? 0, what).toBeLessThanOrEqual(Math.min(until, last + MARK_MS));
        }
      } else if (key.startsWith('hold/')) {
        const was = value as Hold;
        const is = after.get(key) as Hold | undefined;
        const kept = is !== undefined && after.has(resultKeyOf(key));
        // An answer that had ended doesn't come back; one that was live can still be collected.
        if (was.resultUntil <= mark) expect(kept, what).toBe(false);
        else if (highest === mark) expect(kept && is.resultUntil >= Math.min(was.resultUntil, low + DAY), what).toBe(true);
        if (!kept || now >= is.resultUntil) continue;
        seen.answers += 1;
        const session = after.get(sessionKey(Number(/h(\d+)-/.exec(key)![1]))) as SessionRecord | undefined;
        expect(session !== undefined && sessionEndsAt(session) >= is.resultUntil - 1, `${what}: the answer outlives its session`).toBe(true);
      }
    }
    // The first sweep after the reset takes nothing that is live by the clock everybody now has.
    // (A ms later: at the reset's own time a start that came after the old mark leaves what it has just lowered.)
    const live = [...after].filter(([key, value]) => key.startsWith(SESSION_PREFIX) && !sessionEnded(value as SessionRecord, now + 1)).map(([key]) => key);
    await sweepSessions(store, { now: now + 1 });
    expect([...(await stateOf(store)).keys()].filter((key) => key.startsWith(SESSION_PREFIX)), `case ${n}`).toEqual(live);
  }
  // The cases reach what they are for.
  for (const [what, count] of Object.entries(seen)) expect(count, what).toBeGreaterThan(100);
});
