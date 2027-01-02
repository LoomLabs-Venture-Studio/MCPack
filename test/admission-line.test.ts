/**
 * Turns at the admission records (`src/plans/admission-line.ts`): the line by itself on a clock the test moves, plans and
 * held calls of many people at the same moment in one copy and in three over one journal, and random requests at the same
 * moment against a model that takes them one by one in the order the journal has them.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { rm } from 'node:fs/promises';
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { Decision, Principal, RiskEngine } from '../src/contracts.js';
import { ADMISSION_TRIES, ADMISSION_TURN_MS, ADMISSION_WAIT_MS, createAdmissionLine, MAX_WAITING, MAX_WAITING_PER_PERSON } from '../src/plans/admission-line.js';
import type { AdmissionPlace } from '../src/plans/admission-line.js';
import { admit, EMPTY_USER, limitsFor, mergeAdmission, pruneDeployment, takeToken } from '../src/plans/admission.js';
import type { UserAdmission } from '../src/plans/admission.js';
import { admitCallHold } from '../src/holds/admit.js';
import { DEPLOYMENT_ADMISSION_KEY, userAdmissionKeyOf } from '../src/plans/plan-store.js';
import type { Rulebook } from '../src/rulebook/types.js';
import type { CallerEvidenceRecord } from '../src/state/store.js';
import { textOf } from './support/counting-upstream.js';
import { journalHome, key, lockTable, person, ring, RULEBOOK, startGate } from './support/journal-gate.js';
import type { JournalGate, StartGateOptions } from './support/journal-gate.js';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe('the line', () => {
  /** A line on a clock that `pass` moves, with its timer. */
  function fixture() {
    vi.useFakeTimers();
    let now = 0;
    const line = createAdmissionLine(() => now);
    const had: string[] = [];
    return {
      line,
      /** The names of those that had a turn, in order; `name:no` for one that is to be refused. */
      had,
      ask: (place: AdmissionPlace, name: string): void => {
        const turn = place.turn();
        if (typeof turn === 'boolean') had.push(turn ? name : `${name}:no`);
        else void turn.then((yes) => had.push(yes ? name : `${name}:no`));
      },
      pass: async (ms: number): Promise<void> => {
        for (let left = ms; left >= 0; left -= 100) {
          const step = Math.min(left, 100);
          now += step;
          await vi.advanceTimersByTimeAsync(step);
        }
      },
    };
  }

  it('a free turn is had at once, without a timer, and so is the next', () => {
    const { line } = fixture();
    for (let i = 0; i < 3; i += 1) {
      const place = line.join('a');
      expect(place.turn()).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      place.done();
    }
  });

  it("one person's requests go in the order they came, also one that tries again; people go round", async () => {
    const f = fixture();
    const names = ['a1', 'a2', 'a3', 'b1', 'b2', 'c1'];
    const places = Object.fromEntries(names.map((name) => [name, f.line.join(name[0]!)]));
    // a2 asks before a1 does: a1 came first, so it is a's next. a3 has the turn meanwhile.
    for (const name of ['a3', 'a2', 'a1', 'b1', 'b2', 'c1']) f.ask(places[name]!, name);
    expect(f.line.waiting).toBe(5);
    places['a3']!.done();
    await f.pass(0);
    // a1 lost to another copy and asks again: still before a2.
    f.ask(places['a1']!, 'a1');
    for (const name of ['b1', 'c1', 'a1', 'b2', 'a2']) {
      await f.pass(0);
      expect(f.had.at(-1)).toBe(name);
      places[name]!.done();
    }
    expect(f.had).toEqual(['a3', 'a1', 'b1', 'c1', 'a1', 'b2', 'a2']);
    expect([f.line.waiting, vi.getTimerCount()]).toEqual([0, 0]);
  });

  it('goes on without a turn that takes too long, whose end then ends nobody else’s', async () => {
    const f = fixture();
    const [stuck, next, last] = ['a', 'b', 'c'].map((who) => f.line.join(who)) as [AdmissionPlace, AdmissionPlace, AdmissionPlace];
    f.ask(stuck, 'stuck');
    f.ask(next, 'next');
    f.ask(last, 'last');
    await f.pass(ADMISSION_TURN_MS - 100);
    expect(f.had).toEqual(['stuck']);
    await f.pass(100);
    expect(f.had).toEqual(['stuck', 'next']);
    stuck.done();
    await f.pass(0);
    expect(f.had).toEqual(['stuck', 'next']);
    next.done();
    await f.pass(0);
    expect(f.had).toEqual(['stuck', 'next', 'last']);
  });

  it('refuses at each bound: the tries, the time and the number that wait, for a person and in all', async () => {
    const f = fixture();
    const often = f.line.join('a');
    for (let i = 0; i < ADMISSION_TRIES; i += 1) expect(often.turn()).toBe(true);
    expect(often.turn()).toBe(false);

    // The turn goes from one that takes too long to the next, until the time of the others is over.
    for (let i = 0; i < 20; i += 1) f.ask(f.line.join('b'), `b${i}`);
    await f.pass(ADMISSION_WAIT_MS);
    const turns = f.had.filter((name) => !name.endsWith(':no')).length;
    expect(turns).toBeGreaterThanOrEqual(ADMISSION_WAIT_MS / ADMISSION_TURN_MS);
    expect(f.had).toHaveLength(20);
    expect([f.line.waiting, turns < 20]).toEqual([0, true]);

    await f.pass(ADMISSION_TURN_MS);
    const holder = f.line.join('holder');
    expect(holder.turn()).toBe(true);
    for (let i = 0; i < MAX_WAITING_PER_PERSON; i += 1) expect(f.line.join('c').turn()).toBeInstanceOf(Promise);
    expect(f.line.join('c').turn()).toBe(false);
    for (let i = MAX_WAITING_PER_PERSON; i < MAX_WAITING; i += 1) expect(f.line.join(`d${i % 100}`).turn()).toBeInstanceOf(Promise);
    expect(f.line.join('e').turn()).toBe(false);
  });
});

describe('the creation rate', () => {
  it('no moment refills the bucket twice, when a request is judged after one that came later', () => {
    const limits = { ...limitsFor(undefined, undefined), perMinute: 60, burst: 2, openPlans: 50, pendingHolds: 50 };
    const none = pruneDeployment({ buckets: {} }, 0);
    const ok = (result: { ok: boolean; user?: UserAdmission }): UserAdmission => result.user!;
    const ways: Record<string, (user: UserAdmission, now: number) => UserAdmission | undefined> = {
      refused: (user, now) => takeToken(user, limits, now),
      plan: (user, now) => ok(admit(user, none, limits, { key: `p${now}`, expiresAt: now + 1e6, held: false, aboveCap: false, now })),
      hold: (user, now) => ok(admitCallHold(user, none, limits, { expiresAt: now + 1e6, now })),
      merged: (user, now) => takeToken(mergeAdmission(EMPTY_USER, [user], limits, now), limits, now),
    };
    for (const [way, take] of Object.entries(ways)) {
      // Two tokens at 5,000 and at 1,000, which came first: the next is there a second after 5,000, not before.
      const spent = take(take(EMPTY_USER, 5_000)!, 1_000)!;
      expect([way, take(spent, 5_999), take(spent, 6_000)?.rate]).toEqual([way, undefined, { tokens: 0, at: 6_000 }]);
    }
  });
});

const NOTE_HELD: Rulebook = {
  ...RULEBOOK,
  tools: {
    ...RULEBOOK.tools,
    note: { needsPlan: false, effect: 'note', sideEffects: 'once', hold: { when: [{ id: 'note.any', arg: '/text', op: 'exists' }], approverRole: 'finance' }, deadLetter: { role: 'ops' } },
  },
} as Rulebook;

/** Copies of one deployment over one journal. */
async function copies(n: number, options: Partial<StartGateOptions> = {}): Promise<JournalGate[]> {
  const home = await journalHome('mcpack-al-');
  cleanups.push(() => rm(home.root, { recursive: true, force: true }));
  const locks = lockTable();
  const keys = { content: ring(key('c1')), principal: ring(key('p1')), request: ring(key('r1')) };
  const gates: JournalGate[] = [];
  for (let i = 0; i < n; i += 1) {
    const gate = await startGate(home, { keys, rulebook: NOTE_HELD, ...options, store: { locks: locks.provider() } });
    cleanups.push(() => gate.close());
    gates.push(gate);
  }
  return gates;
}
/** A person in the role `agent`. */
const human = (name: string): Principal => person('person-a', { userKey: `user-${name}`, quotaKey: `quota-${name}` });
const PLAN = { goal: 'g', tools: ['issue_refund'] };
const statusOf = (result: CallToolResult): string => /"status":"(\w+)"/.exec(textOf(result))?.[1] ?? 'refused';

describe('many people at the same moment', () => {
  it.each([1, 3])('%i copies: no plan and no held call is refused when no limit is reached', async (n) => {
    const gates = await copies(n);
    // More than one request has tries: racing for the record would leave some out.
    const asked = Array.from({ length: ADMISSION_TRIES + 40 }, (_, i) => {
      const gate = gates[i % n]!;
      return i % 2 === 0 ? gate.call(human(`${i}`), 'declare_intent', PLAN) : gate.call(human(`${i}`), 'note', { text: `${i}` });
    });
    const answers = (await Promise.all(asked)).map(statusOf);
    expect(answers).toEqual(answers.map((_, i) => (i % 2 === 0 ? 'approved' : 'held')));
  });

  it('a turn is over once the batch is queued: one flush carries many', async () => {
    const [g] = await copies(1);
    await g!.call(human('first'), 'note', { text: 'first' });
    const before = g!.store.journalMetrics().flushes;
    await Promise.all(Array.from({ length: 40 }, (_, i) => g!.call(human(`${i}`), i % 2 === 0 ? 'declare_intent' : 'note', i % 2 === 0 ? PLAN : { text: `${i}` })));
    expect(g!.store.journalMetrics().flushes - before).toBeLessThan(10);
  });

  it("nobody waits for another's risk engine", async () => {
    const allow = (ctx: { decisionId: string; policyHash: string }): Decision =>
      ({ outcome: 'allow', decisionId: ctx.decisionId, policyHash: ctx.policyHash, engine: { name: 'slow', version: '1' }, scores: {}, rulesFired: [] }) as unknown as Decision;
    let answer!: () => void;
    const thinking = new Promise<void>((resolve) => (answer = resolve));
    const riskEngine = {
      name: 'slow',
      version: '1',
      evaluateCall: allow,
      evaluatePlan: async (ctx: Parameters<NonNullable<RiskEngine['evaluatePlan']>>[0]) => {
        if (ctx.request.goal === 'think') await thinking;
        return allow(ctx);
      },
    } as unknown as RiskEngine;
    const [g] = await copies(1, { riskEngine });
    // The line's own timer stands still: a turn held for the engine would never end.
    vi.useFakeTimers({ toFake: ['setInterval'] });
    const first = g!.call(human('a'), 'declare_intent', { ...PLAN, goal: 'think' });
    expect(statusOf(await g!.call(human('b'), 'declare_intent', PLAN))).toBe('approved');
    expect(statusOf(await g!.call(human('a'), 'note', { text: 'x' }))).toBe('held');
    answer();
    expect(statusOf(await first)).toBe('approved');
  });

  it('everybody in the line is answered when the gate closes', async () => {
    const [g] = await copies(1);
    const asked = Promise.all(Array.from({ length: 50 }, (_, i) => g!.call(human(`${i}`), 'declare_intent', PLAN).then(statusOf, () => 'threw')));
    await g!.close();
    const answers = await asked;
    expect(answers.filter((answer) => answer !== 'approved' && answer !== 'refused' && answer !== 'threw')).toEqual([]);
  });
});

// ─── Random requests against a model ─────────────────────────────────────────

const LIMITS = { openPlans: 4, pendingHolds: 4, perMinute: 60, burst: 6, deploymentWide: 45 };
const ABOVE_CAP_PER_DAY = 2;
const MODEL_RULEBOOK: Rulebook = {
  ...NOTE_HELD,
  admission: LIMITS,
  planCaps: { '*': { tools: { issue_refund: { calls: 20, measure: 1_000_000 } }, maxExpiresInSeconds: 7 * 86_400, aboveCapPerDay: ABOVE_CAP_PER_DAY } },
} as Rulebook;

type Kind = 'plan' | 'short plan' | 'above' | 'invalid' | 'hold';
interface Request {
  readonly id: string;
  readonly who: string;
  readonly kind: Kind;
}
const PEOPLE = ['p0', 'p1', 'p2', 'p3', 'p4'];

/**
 * The limits as the documentation states them, one request at a time. It shares no code with the gate. Within a round
 * the time stands still, so nothing ends and no token comes back.
 */
function model() {
  const people = new Map(PEOPLE.map((who) => [who, { tokens: LIMITS.burst, at: 0, open: [] as number[], holds: 0, above: 0 }]));
  let deployment = 0;
  return {
    people,
    deployment: () => deployment,
    startRound(now: number): void {
      for (const p of people.values()) {
        p.tokens = Math.min(LIMITS.burst, p.tokens + ((now - p.at) * LIMITS.perMinute) / 60_000);
        p.at = now;
        p.open = p.open.filter((end) => end > now);
      }
    },
    /** Every limit the request would be refused by now. */
    reached({ who, kind }: Request): string[] {
      const p = people.get(who)!;
      if (kind === 'invalid') return ['plan.invalid_request'];
      const name = kind === 'hold' ? 'hold' : 'plan';
      return [
        ...(deployment + (kind === 'above' ? 2 : 1) > LIMITS.deploymentWide ? [`${name}.deployment_limit`] : []),
        ...(p.tokens < 1 ? [`${name}.rate_limit`] : []),
        ...(kind !== 'hold' && p.open.length >= LIMITS.openPlans ? ['plan.open_limit'] : []),
        ...(kind === 'above' && p.above >= ABOVE_CAP_PER_DAY ? ['plan.above_cap_limit'] : []),
        ...((kind === 'hold' || kind === 'above') && p.holds >= LIMITS.pendingHolds ? [`${name}.pending_hold_limit`] : []),
      ];
    },
    admit({ who, kind }: Request): void {
      const p = people.get(who)!;
      p.tokens -= 1;
      deployment += kind === 'above' ? 2 : 1;
      if (kind !== 'hold') p.open.push(p.at + (kind === 'short plan' ? 1_000 : 3_600_000));
      if (kind === 'hold' || kind === 'above') p.holds += 1;
      if (kind === 'above') p.above += 1;
    },
    /** A refused plan request takes a token while there is one; a refused held call takes none. */
    refuse({ who, kind }: Request): void {
      const p = people.get(who)!;
      if (kind !== 'hold' && p.tokens >= 1) p.tokens -= 1;
    },
  };
}

/** Numbers below `below`, the same for the same seed. */
function random(seed: number): (below: number) => number {
  let state = Math.imul(seed, 2_654_435_761);
  return (below) => {
    state = (Math.imul(state ^ (state >>> 15), 2_246_822_519) + 0x9e3779b9) | 0;
    return ((state ^ (state >>> 13)) >>> 0) % below;
  };
}

const KINDS: readonly Kind[] = ['plan', 'plan', 'short plan', 'above', 'invalid', 'hold', 'hold'];
const send = (gate: JournalGate, { who, kind, id }: Request): Promise<CallToolResult> => {
  if (kind === 'hold') return gate.call(human(who), 'note', { text: id });
  if (kind === 'invalid') return gate.call(human(who), 'declare_intent', { goal: id, tools: [] });
  return gate.call(human(who), 'declare_intent', {
    ...PLAN, goal: id, expires_in_seconds: kind === 'short plan' ? 1 : 3_600, ...(kind === 'above' ? { limits: { issue_refund: { max_calls: 21 } } } : {}),
  });
};

describe('random requests at the same moment', () => {
  it.each([1, 2, 3, 4, 5, 6].flatMap((seed) => [1, 3].map((n) => [seed, n] as const)))(
    'seed %i, copies %i: in the order of the journal, each is admitted when no limit is reached and refused only by one that is',
    async (seed, n) => {
      const gates = await copies(n, { rulebook: MODEL_RULEBOOK, evidenceProfile: 'raw' });
      const { store, home, keys } = gates[0]!;
      const pick = random(seed);
      const m = model();
      let after = 0;
      for (let round = 0; round < 5; round += 1) {
        home.clock.t += [0, 700, 2_500, 4_000][pick(4)]!;
        const asked = Array.from({ length: 20 }, (_, i): Request => ({ id: `r${round}-${i}`, who: PEOPLE[pick(PEOPLE.length)]!, kind: KINDS[pick(KINDS.length)]! }));
        const byId = new Map(asked.map((request) => [request.id, request]));
        const byDecision = new Map<string, Request>();
        const answers = new Map<Request, string>();
        // The sweep writes and deletes the same records at the same time.
        const swept = gates[pick(n)]!.sweep();
        await Promise.all(asked.map(async (request) => {
          const answer = await send(gates[pick(n)]!, request);
          byDecision.set(/dec_[\w-]+/.exec(textOf(answer))?.[0] ?? '', request);
          answers.set(request, statusOf(answer));
        }));
        await swept;

        // The round's records, in the order of the journal.
        await store.catchUp();
        const records = await store.readAfter(after, { limit: 100_000, fresh: true });
        after = store.headSeq;
        const admitted: Request[] = [];
        const refused: Request[] = [];
        m.startRound(home.clock.t);
        for (const line of records) {
          const record = line.kind === 'evidence' ? (line.record as unknown as CallerEvidenceRecord) : undefined;
          if (record === undefined || !['plan', 'held', 'denied'].includes(record.phase) || !/^dec_[\w-]+$/.test(record.decisionId)) continue;
          const args = record.args as { goal?: string; text?: string } | undefined;
          const request = (byDecision.get(record.decisionId) ?? byId.get(args?.goal ?? args?.text ?? ''))!;
          const reached = m.reached(request);
          if (record.outcome === 'deny') {
            expect(reached, `${request.id} ${request.who} ${request.kind}`).toContain(record.rulesFired[0]);
            m.refuse(request);
            refused.push(request);
          } else {
            expect([request, reached]).toEqual([request, []]);
            m.admit(request);
            admitted.push(request);
          }
        }

        // Every request has one record, which says what its caller was told.
        expect([...admitted, ...refused].map(({ id }) => id).sort()).toEqual([...byId.keys()].sort());
        for (const request of admitted) expect([request, answers.get(request)]).toEqual([request, request.kind.includes('plan') ? 'approved' : 'held']);
        for (const request of refused) expect([request, answers.get(request)]).toEqual([request, 'refused']);
        // In one copy a person's plans were judged as they came.
        const plansOf = (who: string, of: readonly Request[]): string[] => of.filter((r) => r.who === who && r.kind.includes('plan')).map(({ id }) => id);
        const inOrder = admitted.filter((request) => answers.get(request) === 'approved');
        if (n === 1) for (const who of PEOPLE) expect(plansOf(who, inOrder)).toEqual(plansOf(who, asked.filter((request) => inOrder.includes(request))));

        // What is stored is what the model counts.
        const { buckets } = (await store.get<{ buckets: Record<string, number> }>(DEPLOYMENT_ADMISSION_KEY, { fresh: true }))!.value;
        expect(Object.values(buckets).reduce((a, b) => a + b, 0)).toBe(m.deployment());
        for (const [who, counted] of m.people) {
          const stored = (await store.get<UserAdmission>(userAdmissionKeyOf(keys.content, `user-${who}`), { fresh: true }))?.value ?? EMPTY_USER;
          const open = stored.open.filter((plan) => plan.expiresAt > home.clock.t).length;
          expect([who, open, stored.holds.length, stored.aboveCap.length]).toEqual([who, counted.open.length, counted.holds, counted.above]);
          const tokens = stored.rate.tokens < 0 ? LIMITS.burst : Math.min(LIMITS.burst, stored.rate.tokens + ((home.clock.t - stored.rate.at) * LIMITS.perMinute) / 60_000);
          expect(tokens, who).toBeCloseTo(counted.tokens, 6);
        }
      }
    },
  );
});
