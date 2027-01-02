/**
 * Admission records over time: the sweep deletes a person's record once it limits nobody, and has for as long as a clock
 * reset can reach back. Nobody is given more than with the record kept. And the gate without a sweep, whose declares let go
 * of plans and records themselves. Through a real `clock-reset`: clock-reset.test.ts.
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBuildBackend } from '../src/backend.js';
import type { Principal } from '../src/contracts.js';
import { MCPackEngine } from '../src/core.js';
import { createGate } from '../src/gate.js';
import { admitCallHold } from '../src/holds/admit.js';
import type { FileStateStore } from '../src/journal/file-store.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import {
  ABOVE_CAP_WINDOW_MS,
  admit,
  DEFAULT_UNUSED_BURST,
  EMPTY_DEPLOYMENT,
  EMPTY_USER,
  everyLimit,
  isSpentAdmission,
  isUnusedBurst,
  limitsFor,
  mergeAdmission,
  pruneDeployment,
  pruneUser,
  takeToken,
  USER_ADMISSION_PREFIX,
  WATCH_DEPLOYMENT_ADMISSION_KEY,
  WATCH_USER_ADMISSION_PREFIX,
} from '../src/plans/admission.js';
import type { UserAdmission } from '../src/plans/admission.js';
import { ADMISSION_TURN_MS } from '../src/plans/admission-line.js';
import { DECLARE_LOOKS, RESET_REACH_MS, SWEEP_PLANS, sweepAdmission } from '../src/plans/over-time.js';
import { createPlanStore, DEPLOYMENT_ADMISSION_KEY, userAdmissionKeyOf } from '../src/plans/plan-store.js';
import { snapshotRoleConfig } from '../src/roles.js';
import { DEFAULT_ADMISSION } from '../src/rulebook/types.js';
import type { AdmissionLimits, NormalisedRulebook, Rulebook } from '../src/rulebook/types.js';
import { startAssembled } from '../src/serve.js';
import { createGateClock, createMemoryStateStore } from '../src/state/memory-store.js';
import type { MemoryStateStore } from '../src/state/memory-store.js';
import type { StateStore } from '../src/state/store.js';
import type { MCPackConfig } from '../src/types.js';
import { testRing, textOf } from './support/counting-upstream.js';
import { assembleEnforcing } from './support/enforce.js';
import { ALICE, journalHome, json, key, person, ring, startGate, T0 } from './support/journal-gate.js';
import type { JournalGate } from './support/journal-gate.js';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const burst = DEFAULT_UNUSED_BURST;
const LIMITS = everyLimit(undefined);
const SETTINGS = { limits: LIMITS, burst };

/** A record with a full bucket and nothing in it, and what `more` adds. */
const admission = (more: Partial<UserAdmission> = {}): UserAdmission => ({ open: [], holds: [], aboveCap: [], unused: [], rate: { tokens: 20, at: T0 }, ...more });
async function keysOf(store: StateStore, prefix = ''): Promise<string[]> {
  const keys: string[] = [];
  for await (const [name] of store.scan(prefix)) keys.push(name);
  return keys;
}
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.useRealTimers();
});

describe('a record that limits nobody says what no record says', () => {
  /** Mulberry32: the same records on every run. */
  function random(seed: number): () => number {
    let a = seed;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    };
  }
  type Limits = ReturnType<typeof limitsFor>;

  /** Every answer of src/plans/admission.ts, and of a call hold's admission, about `user` at `now`. */
  function answers(user: UserAdmission, now: number, limits: Limits, used: boolean): unknown {
    const settled = pruneUser(user, now, () => used, burst);
    const deployment = pruneDeployment(EMPTY_DEPLOYMENT, now);
    const other = admission({ rate: { tokens: 0.5, at: now }, aboveCap: [now] });
    const what = { key: 'plan/new', expiresAt: now + HOUR, now };
    const token = takeToken(user, limits, now);
    return {
      burst: isUnusedBurst(settled, burst),
      plan: admit(settled, deployment, limits, { ...what, held: false, aboveCap: false }),
      engineHold: admit(settled, deployment, limits, { ...what, held: true, aboveCap: false }),
      aboveCap: admit(settled, deployment, limits, { ...what, held: true, aboveCap: true }),
      // A call hold's admission prunes only the holds, and a refusal nothing: the next prune drops what is left.
      callHold: ((held) => (held.ok ? { ...held, user: pruneUser(held.user, now, () => used, burst) } : held))(admitCallHold(user, deployment, limits, { expiresAt: now + HOUR, now })),
      token: token === undefined ? undefined : pruneUser(token, now, () => used, burst),
      carried: admit(mergeAdmission(other, [settled], limits, now), deployment, limits, { ...what, held: true, aboveCap: true }),
      merged: admit(mergeAdmission(settled, [other], limits, now), deployment, limits, { ...what, held: true, aboveCap: true }),
    };
  }

  it('at that time and at any later one, for every role, whether its plans were used or not (4,000 records)', () => {
    const next = random(20270102);
    const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
    const some = <T>(make: () => T): T[] => Array.from({ length: pick([0, 0, 0, 1, 2]) }, make);
    const within = (ms: number): number => T0 + Math.floor((next() * 2 - 1) * ms);
    const role = (): Limits => ({ openPlans: pick([1, 3]), pendingHolds: pick([1, 3]), perMinute: pick([0, 1, 1, 60, 60]), burst: pick([0, 1, 5, 20]), deploymentWide: 10_000, aboveCapPerDay: pick([1, 3]) });
    let spent = 0;
    for (let i = 0; i < 4_000; i += 1) {
      const limits = Array.from({ length: pick([1, 2, 3]) }, role);
      const user: UserAdmission = {
        open: some(() => ({ key: `plan/${i}`, expiresAt: within(2 * HOUR), auto: pick([true, false]) })),
        holds: some(() => within(2 * HOUR)),
        aboveCap: some(() => within(DAY)),
        unused: some(() => within(2 * HOUR)),
        rate: { tokens: pick([-1, 0, 0.25, 4, 19, 20]), at: within(HOUR) },
      };
      const at = T0 + Math.floor(next() * 2 * DAY);
      if (!isSpentAdmission(user, at, limits, burst)) continue;
      spent += 1;
      for (const now of [at, at + 1, at + Math.floor(next() * 3 * DAY)]) {
        for (const limit of limits) for (const used of [true, false]) expect(answers(user, now, limit, used)).toEqual(answers(EMPTY_USER, now, limit, used));
      }
    }
    expect(spent).toBeGreaterThan(1_000);
    expect(spent).toBeLessThan(3_000);
  });

  const perRole = (role: Partial<AdmissionLimits>) => everyLimit({ admission: { ...DEFAULT_ADMISSION, perRole: { batch: role } }, planCaps: {} } as unknown as NormalisedRulebook);
  const cases: readonly [string, UserAdmission, number, (readonly AdmissionLimits[])?][] = [
    ['an open plan an approver allowed: its expiry', admission({ open: [{ key: 'plan/a', expiresAt: T0 + HOUR, auto: false }] }), T0 + HOUR],
    ['a plan approved by rule: an hour after its expiry, when the unused-plans alert forgets it', admission({ open: [{ key: 'plan/a', expiresAt: T0 + HOUR, auto: true }] }), T0 + 2 * HOUR],
    ['a hold: when it stops counting', admission({ holds: [T0 + 15 * MINUTE] }), T0 + 15 * MINUTE],
    ['an above-cap request: a day later', admission({ aboveCap: [T0 + 1] }), T0 + 1 + ABOVE_CAP_WINDOW_MS],
    ['an unused plan: an hour later', admission({ unused: [T0 + 1] }), T0 + 1 + HOUR],
    ['an empty bucket: once it is full', admission({ rate: { tokens: 0, at: T0 } }), T0 + 20 * SECOND],
    ['the same, where another role has a larger bucket that fills more slowly', admission({ rate: { tokens: 0, at: T0 } }), T0 + 100 * MINUTE, perRole({ burst: 100, perMinute: 1 })],
    ['a bucket that is full for every role already: not before its last token was taken', admission({ rate: { tokens: 20, at: T0 + 5 } }), T0 + 5],
  ];
  it.each(cases)('to the ms: %s', async (_what, user, from, limits = LIMITS) => {
    const store = createMemoryStateStore();
    await store.commit({ put: { [`${USER_ADMISSION_PREFIX}a`]: user } });
    await sweepAdmission(store, { now: from - 1 + RESET_REACH_MS, limits, burst });
    expect(await keysOf(store)).toHaveLength(1);
    await sweepAdmission(store, { now: from + RESET_REACH_MS, limits, burst });
    expect(await keysOf(store)).toEqual([]);
  });

  it('a bucket that never refills is kept for good', () => {
    expect(isSpentAdmission(admission({ rate: { tokens: 19, at: T0 } }), T0 + 10_000 * DAY, perRole({ perMinute: 0 }), burst)).toBe(false);
  });
});

describe('the sweep of admission records', () => {
  const LATE = T0 + RESET_REACH_MS + DAY;

  it("deletes enforce's and watch's, and leaves the deployment's counts and what MCPack never writes", async () => {
    const store = createMemoryStateStore();
    const stays = { [DEPLOYMENT_ADMISSION_KEY]: { buckets: {} }, [WATCH_DEPLOYMENT_ADMISSION_KEY]: { buckets: {} }, [`${USER_ADMISSION_PREFIX}odd`]: { open: [] }, [`${USER_ADMISSION_PREFIX}text`]: 'x', [`${USER_ADMISSION_PREFIX}busy`]: admission({ aboveCap: [T0 + 2 * DAY] }) };
    await store.commit({ put: { ...stays, [`${USER_ADMISSION_PREFIX}a`]: admission(), [`${WATCH_USER_ADMISSION_PREFIX}b`]: admission() } });
    await sweepAdmission(store, { now: LATE, ...SETTINGS });
    expect(await keysOf(store)).toEqual(Object.keys(stays).sort());
  });

  it('one that a declare writes while the sweep reads stays as written', async () => {
    const memory = createMemoryStateStore();
    const name = `${USER_ADMISSION_PREFIX}a`;
    const written = admission({ aboveCap: [LATE], rate: { tokens: 3, at: LATE } });
    await memory.commit({ put: { [name]: admission(), [`${USER_ADMISSION_PREFIX}b`]: admission() } });
    const scan: StateStore['scan'] = async function* (prefix, options) {
      yield* memory.scan(prefix, options);
      if (prefix === USER_ADMISSION_PREFIX) await memory.commit({ put: { [name]: written } });
    };
    await sweepAdmission({ ...memory, scan }, { now: LATE, ...SETTINGS });
    expect(await keysOf(memory)).toEqual([name]);
    expect((await memory.get(name))!.value).toEqual(written);
  });

  it(`at most ${SWEEP_PLANS} a sweep, each batch with the duty's fence; a copy that lost the duty deletes nothing more`, async () => {
    const memory = createMemoryStateStore();
    await memory.commit({ put: { 'duty/sweep': 1 } });
    for (let i = 0; i < 5; i += 1) await memory.commit({ put: Object.fromEntries(Array.from({ length: 1_000 }, (_, j) => [`${USER_ADMISSION_PREFIX}${i}-${j}`, admission()])) });
    const fence = { 'duty/sweep': (await memory.get('duty/sweep'))!.version };
    const left = async (): Promise<number> => (await keysOf(memory, USER_ADMISSION_PREFIX)).length;
    await sweepAdmission(memory, { now: LATE, ...SETTINGS, fence: () => fence });
    expect(await left()).toBe(5_000 - SWEEP_PLANS);
    await memory.commit({ put: { 'duty/sweep': 2 } });
    const refused: unknown[] = [];
    await sweepAdmission(memory, { now: LATE, ...SETTINGS, fence: () => fence, fenceRefused: (lost) => refused.push(lost) });
    expect([await left(), refused]).toEqual([5_000 - SWEEP_PLANS, [fence]]);
  });

  it('a declare that read the record just before another copy deleted it reads again, and is counted from nothing', async () => {
    const clock = createGateClock({ wall: () => LATE });
    const memory = createMemoryStateStore({ clock });
    const content = testRing();
    const name = userAdmissionKeyOf(content, ALICE.userKey);
    await memory.commit({ put: { [name]: admission({ aboveCap: [T0], unused: [T0], rate: { tokens: 0, at: T0 } }) } });
    let reads = 0;
    const get: StateStore['get'] = async (asked, options) => {
      const found = await memory.get(asked, options);
      if (asked === name && (reads += 1) === 1) await sweepAdmission(memory, { now: LATE, ...SETTINGS });
      return found as never;
    };
    const plans = createPlanStore({ store: { ...memory, get } as StateStore, contentKey: () => content, rulebook: undefined, policyHash: `sha384:${'0'.repeat(96)}`, mode: 'enforce', isVisible: () => true, toolNames: new Set(['note']), now: () => clock.now() });
    expect(json(await plans.declare({ decisionId: 'dec_1', principal: ALICE, role: 'agent', args: { goal: 'g', tools: ['note'] } })).status).toBe('approved');
    expect(reads).toBe(2);
    expect((await memory.get<UserAdmission>(name))!.value).toMatchObject({ open: [{ auto: true }], aboveCap: [], unused: [], rate: { tokens: 19, at: LATE } });
  });
});

describe('on a journal', () => {
  const ABOVE = { goal: 'much', tools: ['issue_refund'], limits: { issue_refund: { max_calls: 500 } } };
  const declare = async (g: JournalGate, who: Principal, args: Record<string, unknown> = ABOVE): Promise<string> => {
    const text = textOf(await g.call(who, 'declare_intent', args));
    return text.startsWith('{') ? (JSON.parse(text) as { status: string }).status : text.slice(0, 'Plan denied'.length);
  };
  const people = (g: JournalGate): Promise<string[]> => keysOf(g.store, USER_ADMISSION_PREFIX);
  async function start(home: Awaited<ReturnType<typeof journalHome>>, options: Parameters<typeof startGate>[1]): Promise<JournalGate> {
    const g = await startGate(home, options);
    cleanups.push(() => g.crash());
    return g;
  }
  async function newHome() {
    const home = await journalHome('mcpack-ao-');
    cleanups.push(() => rm(home.root, { recursive: true, force: true }));
    return home;
  }
  /** As the tests of plans over time: compact with everything acknowledged. */
  async function compact(store: FileStateStore): Promise<void> {
    await store.commit({ put: { 'test/flushed': store.clock.now() } });
    let last = { evidenceSeq: 0, seq: 0 };
    for (const record of await store.readAfter(0, { limit: 1_000_000 })) if (record.kind === 'evidence') last = record.record;
    await store.commit({ put: { 'mcpack/sink': { v: 0, evidenceSeq: last.evidenceSeq, seq: last.seq } } });
    expect(await store.compact({ eventsFloor: Number.MAX_SAFE_INTEGER, checkpoints: false, anchoredSeq: null, fence: {} })).toMatchObject({ done: true });
  }

  it('a day of people who never come back is gone a month later; one who does is limited as before, and as a new person is', async () => {
    const g = await start(await newHome(), { keys: { content: ring(key('c1')), principal: ring(key('p1')), request: ring(key('r1')) } });
    const agent = (name: string): Principal => person('person-a', { userKey: `u-${name}`, quotaKey: `q-${name}` });
    for (let i = 0; i < 24; i += 1) {
      await declare(g, agent(`${i}`), { goal: 'g', tools: ['issue_refund'] });
      g.advance(HOUR);
      await g.sweep();
    }
    const limited = async (who: Principal): Promise<string[]> => [await declare(g, who), await declare(g, who), await declare(g, who), await declare(g, who)];
    const all = ['held', 'held', 'held', 'Plan denied'];
    expect(await limited(ALICE)).toEqual(all);
    expect(await people(g)).toHaveLength(25);
    g.advance(DAY);
    await g.sweep();
    expect(await people(g)).toHaveLength(25);
    g.advance(RESET_REACH_MS);
    await g.sweep();
    expect(await people(g)).toEqual([]);
    expect(await limited(ALICE)).toEqual(all);
    expect(await limited(agent('new'))).toEqual(all);
  });

  it("the counts a content-key change carried limit as long as they did, then go, and their names leave the carried list", async () => {
    const home = await newHome();
    const [c1, c2] = [key('c1'), key('c2')];
    const same = { principal: ring(key('p1')), request: ring(key('r1')) };
    const before = await start(home, { keys: { content: ring(c1), ...same } });
    for (let i = 0; i < 3; i += 1) expect(await declare(before, ALICE)).toBe('held');
    await before.close();
    cleanups.pop();
    const g = await start(home, { keys: { content: ring(c2, [c1]), ...same } });
    const carried = async (): Promise<number> => Object.keys((await g.store.get<{ items: object }>('mcpack/carried'))?.value.items ?? {}).filter((name) => name.startsWith(USER_ADMISSION_PREFIX)).length;
    await g.sweep();
    expect([await declare(g, ALICE), await carried(), (await people(g)).length]).toEqual(['Plan denied', 1, 2]);
    g.advance(DAY);
    await g.sweep();
    expect([await declare(g, ALICE), (await people(g)).length]).toEqual(['held', 2]);
    g.advance(RESET_REACH_MS);
    await g.sweep();
    expect(await people(g)).toHaveLength(1);
    await compact(g.store);
    expect(await carried()).toBe(0);
    for (let i = 0; i < 3; i += 1) expect(await declare(g, ALICE)).toBe('held');
    expect(await declare(g, ALICE)).toBe('Plan denied');
  });
});

describe('a gate without a rulebook or a risk engine', () => {
  const NOTE = { goal: 'g', tools: ['note'], expires_in_seconds: 60 };
  function gate(wrap: (store: MemoryStateStore) => StateStore = (store) => store) {
    vi.useFakeTimers();
    let wall = T0;
    const memory = createMemoryStateStore({ clock: createGateClock({ wall: () => wall }) });
    const built = createBuildBackend([{ name: 'note', inputSchema: { type: 'object' }, handler: () => 'noted' }]);
    const roles = snapshotRoleConfig({ agent: { tools: ['note'] } }, ['note'], { mode: 'enforce', allowAll: false });
    const engine = new MCPackEngine(built.toolDefinitions, { roles });
    const timers = vi.getTimerCount();
    const made = createGate({
      mode: 'watch', engine, roles, roleOf: () => 'agent', backend: built.backend, toolNames: new Set(['note']), serverInfo: { name: 'roles', version: '0.0.0' },
      schemas: new Map([['note', { type: 'object' }]]), store: wrap(memory), recordsEvidence: false,
    });
    cleanups.push(() => (made.destroy(), engine.destroy()));
    return {
      memory,
      timers: vi.getTimerCount() - timers,
      advance: (ms: number) => void (wall += ms),
      declare: async (who: string, args: Record<string, unknown> = NOTE) => textOf(await made.callTool(person(who), 'declare_intent', args, new AbortController().signal)),
      left: async () => ({ plans: (await keysOf(memory, 'plan/')).length, people: (await keysOf(memory, WATCH_USER_ADMISSION_PREFIX)).length }),
      other: async () => (await keysOf(memory)).filter((name) => !name.startsWith('plan/') && !name.startsWith(WATCH_USER_ADMISSION_PREFIX)),
    };
  }

  it('lets go of ended plans and of people as others declare, with no timer: what stays is less than twice what still counts', async () => {
    const g = gate();
    for (let i = 0; i < 3_000; i += 1) {
      // Each person comes once; every tenth asks for a plan that is refused, which leaves only their record.
      await g.declare(`p-${i}`, i % 10 === 9 ? { goal: 'g' } : NOTE);
      g.advance(5 * SECOND);
    }
    // Still counting: the plans of the last minute, and the people of the last hour and a minute (the unused-plans alert).
    const { plans, people } = await g.left();
    expect(plans + people).toBeLessThan(2 * (12 + 61 * 12));
    expect(g.timers).toBe(0);
    expect(await g.other()).toEqual([WATCH_DEPLOYMENT_ADMISSION_KEY]);
  });

  it('an open plan and a spent rate count on, however often others declare', async () => {
    const g = gate();
    for (let i = 0; i < 20; i += 1) expect(await g.declare('busy', { ...NOTE, expires_in_seconds: 3_600 })).toContain('approved');
    for (let i = 0; i < 100; i += 1) await g.declare(`p-${i}`);
    expect(await g.declare('busy')).toContain('Plan denied');
    g.advance(20 * SECOND);
    for (let i = 0; i < 12; i += 1) expect(await g.declare('busy')).toContain('approved');
    expect(await g.declare('busy')).toContain('Plan denied');
  });

  it('a plan stays until the ms it expires', async () => {
    const g = gate();
    await g.declare('a');
    for (const [ms, plans] of [[MINUTE - 1, 2], [1, 2]] as const) {
      g.advance(ms);
      await g.declare('b', { ...NOTE, expires_in_seconds: 3_600 });
      expect((await g.left()).plans).toBe(plans);
    }
  });

  it("a person's record written anew while another declare's look deletes it stays as written", async () => {
    let between: (() => Promise<void>) | undefined;
    const g = gate((memory) => ({
      ...memory,
      commit: async (batch, options) => {
        if (Object.values(batch.put).includes(null)) await between?.();
        return memory.commit(batch, options);
      },
    }) as StateStore);
    await g.declare('a');
    const [name] = await keysOf(g.memory, WATCH_USER_ADMISSION_PREFIX);
    const written = admission({ aboveCap: [T0 + 3 * HOUR] });
    between = async () => void (await g.memory.commit({ put: { [name!]: written } }));
    g.advance(3 * HOUR);
    await g.declare('b');
    expect((await g.memory.get(name!))?.value).toEqual(written);
  });

  it('a plan whose write takes long, while others declare and look, is let go of like any other', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let slow = true;
    const g = gate((memory) => ({
      ...memory,
      commit: async (batch, options) => {
        if (slow && Object.keys(batch.put).some((name) => name.startsWith('plan/'))) {
          slow = false;
          await held;
        }
        return memory.commit(batch, options);
      },
    }) as StateStore);
    const first = g.declare('a');
    // Its turn is over when it has taken too long; the others then go on without it.
    const others = Promise.all(Array.from({ length: 5 }, () => g.declare('b', { goal: 'refused' })));
    await vi.advanceTimersByTimeAsync(2 * ADMISSION_TURN_MS);
    await others;
    release();
    expect(await first).toContain('approved');
    g.advance(3 * HOUR);
    for (let i = 0; i < 3; i += 1) await g.declare('b', { goal: 'refused' });
    expect(await g.left()).toEqual({ plans: 0, people: 1 });
  });

  it('forgets none of the plans declared at the same moment', async () => {
    const g = gate();
    const answers: string[] = [];
    for (let i = 0; i < 20; i += 1) answers.push(...(await Promise.all(Array.from({ length: 10 }, (_, j) => g.declare(`p-${i}-${j}`)))));
    const approved = answers.filter((text) => text.includes('approved')).length;
    expect(approved).toBe(200);
    expect(await g.left()).toMatchObject({ plans: approved });
    g.advance(3 * HOUR);
    for (let i = 0; i < 400 / DECLARE_LOOKS + 1; i += 1) await g.declare('last', { goal: 'refused' });
    expect(await g.left()).toEqual({ plans: 0, people: 1 });
  });

  it('a look that fails, or whose delete comes too late, changes no answer, and the records wait for another', async () => {
    let broken: 'get' | 'commit' | undefined;
    const g = gate((memory) => ({
      ...memory,
      clock: memory.clock,
      get: ((name, options) => (broken === 'get' && name.startsWith('plan/') ? Promise.reject(new Error('broken')) : memory.get(name, options))) as StateStore['get'],
      commit: (batch, options) => (broken === 'commit' && Object.values(batch.put).includes(null) ? Promise.resolve({ ok: false, conflict: 'version:plan/x' }) : memory.commit(batch, options)),
    }) as StateStore);
    await g.declare('a');
    g.advance(3 * HOUR);
    for (const how of ['commit', 'get'] as const) {
      broken = how;
      expect(await g.declare('b')).toContain('approved');
      expect((await g.left()).people).toBe(2);
    }
    broken = undefined;
    await g.declare('b');
    await g.declare('b');
    expect(await g.left()).toEqual({ plans: 4, people: 1 });
  });
});

describe('a served gate with a journal', () => {
  const tool = { name: 'note', description: 'Note', inputSchema: { type: 'object' as const }, handler: () => 'noted' };
  /** One declare, then a sweep a month and two days later: the plan's status, and how many people still have a record. */
  async function later(rulebook: Rulebook | null): Promise<{ readonly plans: unknown[]; readonly people: number }> {
    const root = mkdtempSync(join(tmpdir(), 'mcpack-ar-'));
    chmodSync(root, 0o700);
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const file = join(root, 'manifest.json');
    writeFileSync(file, JSON.stringify({ mcpackManifest: 1, deployment: { id: 'sweeps', generation: 1 }, evidence: { profile: 'facts' }, hooks: {}, rulebook, tools: [manifestToolEntry(tool, 'local')] }));
    const k = (id: string) => ({ active: { id, key: randomBytes(32) } });
    const config: MCPackConfig = {
      roles: { agent: { tools: '*' }, batch: { tools: '*' } },
      defaultRole: 'agent',
      keys: { request: k('r1'), requestState: k('s1'), content: k('c1'), webhook: k('w1'), principal: k('p1') },
      manifest: { file, hash: loadManifest(file).hash },
      journal: { dir: join(root, 'journal'), fsyncProbe: 'off' },
    };
    let wall = T0;
    const assembled = await startAssembled(
      assembleEnforcing(config, {
        ...createBuildBackend([tool]),
        serverInfo: { name: 'sweeps', version: '1.0.0' },
        holdSweepMs: 20,
        journalIo: { allowTmpfsForTests: true, exit: () => undefined, wall: () => wall },
        evidenceIo: { log: () => undefined },
      }),
    );
    cleanups.push(() => assembled.handle.destroy());
    const store = assembled.journal!.store()!;
    const now = async () => {
      const plans: unknown[] = [];
      for await (const [, { value }] of store.scan('plan/')) plans.push((value as { status: string }).status);
      return { plans, people: (await keysOf(store, USER_ADMISSION_PREFIX)).length };
    };
    const args = { goal: 'g', tools: ['note'], expires_in_seconds: 60 };
    expect(textOf(await assembled.gate.callTool(assembled.stdioPrincipal, 'declare_intent', args, new AbortController().signal))).toContain('approved');
    expect(await now()).toEqual({ plans: ['approved'], people: 1 });
    wall += RESET_REACH_MS + 2 * DAY;
    await vi.waitFor(async () => expect((await now()).plans).toEqual(['closed']), { timeout: 20_000, interval: 20 });
    const { sweeps } = assembled.gate.holdMetrics();
    await vi.waitFor(() => expect(assembled.gate.holdMetrics().sweeps).toBeGreaterThan(sweeps + 1), { timeout: 20_000, interval: 20 });
    expect(assembled.gate.holdMetrics().errors).toBe(0);
    return now();
  }
  const withAdmission = (batch: Partial<AdmissionLimits>) =>
    ({ version: 1, tools: { note: { needsPlan: true } }, planCaps: { '*': { tools: { note: { calls: 5 } }, maxExpiresInSeconds: 3_600 } }, planApproverRole: 'batch', admission: { ...DEFAULT_ADMISSION, perRole: { batch } } }) as Rulebook;

  it('sweeps the records of people, with a rulebook and without one', async () => {
    expect(await later(withAdmission({ burst: 50 }))).toEqual({ plans: ['closed'], people: 0 });
    expect(await later(null)).toEqual({ plans: ['closed'], people: 0 });
  }, 60_000);

  it("goes by the limits of every role in the rulebook: one whose bucket never refills keeps everyone's", async () => {
    expect(await later(withAdmission({ perMinute: 0 }))).toEqual({ plans: ['closed'], people: 1 });
  }, 60_000);
});
