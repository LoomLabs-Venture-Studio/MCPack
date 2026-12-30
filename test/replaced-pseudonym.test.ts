/**
 * A caller whose pseudonym a principal-key change couldn't make again, because the hold's request was gone or unreadable
 * then (docs/contracts.md §9.2): every record about the hold is still written, and names the caller by the digest of the
 * stored pseudonym, with `caller.pseudonym_replaced` as its second rule; and the caller still finds the hold. Over a real journal with real
 * switches at startup; after each story the chain and `mcpack journal verify` pass.
 */
import { rm } from 'node:fs/promises';
import { afterAll, describe, expect, it } from 'vitest';
import { PERSISTED_LIMITS } from '../src/contracts.js';
import { keyedDigest } from '../src/crypto/digest.js';
import type { RiskEngine } from '../src/engine/risk-engine.js';
import { holdKeyOf, requestKeyOf } from '../src/holds/hold-store.js';
import type { LoadedKey } from '../src/keys/provider.js';
import { recordedCaller } from '../src/plans/plan-store.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { createMemoryStateStore } from '../src/state/memory-store.js';
import { buildCallerEvidence, committedBytesOf, fitRecord } from '../src/state/records.js';
import { textOf } from './support/counting-upstream.js';
import { ALICE, BOB, journalEvidence, journalHome, json, key, LEAD, OPS, person, ring, RULEBOOK, startGate } from './support/journal-gate.js';
import type { GateKeys, JournalGate, JournalHome, StartGateOptions } from './support/journal-gate.js';

const homes: JournalHome[] = [];
afterAll(async () => {
  for (const h of homes) await rm(h.root, { recursive: true, force: true });
});

const DAY = 86_400_000;
const [C1, C2, P1, P2, P3, R1, R2] = ['c1', 'c2', 'p1', 'p2', 'p3', 'r1', 'r2'].map(key) as [LoadedKey, LoadedKey, LoadedKey, LoadedKey, LoadedKey, LoadedKey, LoadedKey];
const keys = (principal: readonly [LoadedKey, ...LoadedKey[]], request = ring(R1), content = ring(C1)): GateKeys => ({ content, principal: ring(principal[0], principal.slice(1)), request });
const FIRST = keys([P1]);
const RULE = 'caller.pseudonym_replaced';
const refunds = (change: object): Rulebook => ({ ...RULEBOOK, tools: { ...RULEBOOK.tools, issue_refund: { ...RULEBOOK.tools['issue_refund'], ...change } } }) as Rulebook;
const RULES = refunds({ deadLetter: { role: 'ops', overrideRole: 'lead' } });

type Fields = Readonly<Record<string, unknown>>;

/** The stories: a first start under p1, then one start for each of `next`; `last` runs on the last one. Gives every record about a hold once the journal has verified. */
async function story<T>(first: (g: JournalGate) => Promise<T>, next: readonly GateKeys[], last: (g: JournalGate, made: T) => Promise<void>, options: Partial<StartGateOptions> = {}): Promise<(holdId: string) => Fields[]> {
  const h = await journalHome('mcpack-rp-');
  homes.push(h);
  let g = await startGate(h, { rulebook: RULES, ...options, keys: FIRST });
  const made = await first(g);
  for (const k of next) {
    await g.close();
    g = await startGate(h, { rulebook: RULES, ...options, keys: k });
  }
  await last(g, made);
  await g.settled();
  await g.close();
  const { records, chain, verifyExit, verifyErr } = await journalEvidence(h, FIRST);
  expect([chain.ok, verifyExit, verifyErr]).toEqual([true, 0, '']);
  return (holdId) => records.map((r) => r.record).filter((r) => r['holdId'] === holdId);
}
/** What a record under `active` calls the caller of a hold whose `held` record is `held`: the auditor's own sum. */
const replaced = (active: LoadedKey, held: Fields): string => keyedDigest(ring(active), 'mcpack-replaced-pseudonym-v1', Buffer.from(held['principalKey'] as string));
/** The records after the switches, as `[phase, rules]`; each must name the caller as `active` replaces it, that rule second. */
const after = (all: readonly Fields[], active: LoadedKey): unknown[] =>
  all
    .filter((r) => (r['principalKey'] as string).startsWith(`hmac-sha384:${active.id}:`))
    .map((r) => {
      const rules = r['rulesFired'] as string[];
      expect([r['principalKey'], rules[1], r['role']]).toEqual([replaced(active, all[0]!), RULE, 'agent']);
      return [r['phase'], rules.filter((_, i) => i !== 1).join('+')];
    });
const requestOf = (g: JournalGate, holdId: string) => g.store.get(requestKeyOf(holdKeyOf(g.keys.content, holdId)));
const refund = async (g: JournalGate, n: number): Promise<string> => g.held('issue_refund', { invoice_id: `inv-${n}`, amount: 15_000, plan_handle: await g.planHandle() });

describe('a hold whose request was gone when the principal key changed', () => {
  it.each<[string, readonly GateKeys[], LoadedKey]>([
    ['the principal key', [keys([P2, P1])], P2],
    ['the principal key twice, the first no longer loaded', [keys([P2, P1]), keys([P3, P2])], P3],
    ['the principal and the content key at once', [keys([P2, P1], ring(R1), ring(C2, [C1]))], P2],
  ])('%s: a swept dead letter is settled as done and by an override, and every refused action is recorded', async (_, next, active) => {
    const ids: string[] = [];
    const about = await story(
      async (g) => {
        ids.push(await g.deadLetter(), await g.deadLetter({ invoice_id: 'inv-8', amount: 13_000 }));
        g.advance(8 * DAY);
        await g.sweep();
      },
      next,
      async (g) => {
        const under = ring(C1);
        expect(await g.act(OPS, ids[0]!, { action: 'redispatch' }, under)).toEqual({ ok: false, reason: 'request_deleted' });
        expect(await g.act(BOB, ids[0]!, { action: 'settle_done' }, under)).toEqual({ ok: false, reason: 'not_found' });
        expect(await g.act(OPS, ids[0]!, { action: 'settle_done', resultRef: 'ref-1' }, under)).toEqual({ ok: true, status: 'completed' });
        expect(await g.act(LEAD, ids[1]!, { action: 'settle_not_done', reason: 'the processor shows no charge' }, under)).toEqual({ ok: true, status: 'not_done' });
        expect((await g.record(ids[1]!, under))!.status).toBe('not_done');
      },
    );
    expect(after(about(ids[0]!), active)).toEqual([['dead_letter', 'dead_letter.request_deleted'], ['dead_letter', 'dead_letter.role'], ['dead_letter', 'dead_letter.settled_done']]);
    expect(after(about(ids[1]!), active)).toEqual([['dead_letter', 'dead_letter.settled_not_done+dead_letter.override']]);
  });

  it('a finished hold: another approval is recorded, and its caller alone still collects the stored answer, while the old key is loaded', async () => {
    let done = '';
    const again = (g: JournalGate, who = ALICE) => g.call(who, 'issue_refund', { hold_id: done });
    const finish = async (g: JournalGate): Promise<void> => {
      done = await refund(g, 1);
      await g.decide(BOB, done);
      await g.settled();
    };
    const about = await story(finish, [keys([P2, P1]), keys([P3, P2, P1])], async (g) => {
      expect(await g.decide(BOB, done)).toEqual({ ok: false, reason: 'already_decided' });
      expect(textOf(await again(g))).toBe('done issue_refund');
      expect(textOf(await again(g, person('person-a', { issuer: 'https://other.example.com' })))).toMatch(/^Refused\./);
      expect(g.calls).toHaveLength(0);
    });
    expect(after(about(done), P3)).toEqual([['approval', 'approval.already_decided']]);
    await story(finish, [keys([P2])], async (g) => expect(textOf(await again(g))).toMatch(/^Refused\./));
  });
});

describe("a hold whose request couldn't be read when the principal key changed, its request key loaded again later", () => {
  const missing = keys([P2, P1], ring(R2));
  const back = keys([P2, P1], ring(R2, [R1]));

  it('a dead letter: its request is deleted when its retention ends, with its record', async () => {
    let dead = '';
    const about = await story(async (g) => void (dead = await g.deadLetter()), [missing, back], async (g) => {
      expect(await requestOf(g, dead)).toBeDefined();
      g.advance(8 * DAY);
      expect(await g.sweep()).toMatchObject({ deadLetters: 1, errors: 0 });
      expect(await requestOf(g, dead)).toBeUndefined();
    });
    expect(after(about(dead), P2)).toEqual([['dead_letter', 'dead_letter.retention_ended']]);
  });

  it('waiting holds: a call is approved and runs, the next is refused at its checks, another and a plan expire, each recorded and no request left', async () => {
    const ids: string[] = [];
    const about = await story(
      async (g) => {
        const handle = json(await g.call(ALICE, 'declare_intent', { goal: 'one refund', tools: ['issue_refund'], limits: { issue_refund: { max_calls: 1 } } })).plan_handle as string;
        for (const n of [1, 2]) ids.push(await g.held('issue_refund', { invoice_id: `inv-${n}`, amount: 15_000, plan_handle: handle }));
        ids.push(await refund(g, 3));
        ids.push(json(await g.call(ALICE, 'declare_intent', { goal: 'a batch', tools: ['issue_refund'], limits: { issue_refund: { max_calls: 25 } } })).hold_id as string);
      },
      [missing, back],
      async (g) => {
        expect(await g.decide(BOB, ids[0]!)).toEqual({ ok: true, status: 'executing' });
        await g.settled();
        expect(await g.decide(BOB, ids[1]!)).toEqual({ ok: true, status: 'refused', refusal: 'over_limits' });
        expect(g.calls).toHaveLength(1);
        g.advance(3 * DAY);
        expect(await g.sweep()).toMatchObject({ expired: 2, errors: 0 });
        for (const id of ids) expect(await requestOf(g, id)).toBeUndefined();
      },
    );
    const run = about(ids[0]!);
    // The run's own `authorized` record is made from the request, which opens again: it names the caller as any call does.
    const authorized = run.find((r) => r['phase'] === 'authorized')!;
    expect(authorized['rulesFired']).toEqual(['hold.run']);
    expect(after(run.filter((r) => r !== authorized), P2)).toEqual([['approval', 'approval.approved'], ['completed', 'hold.completed']]);
    expect(after(about(ids[1]!), P2)).toEqual([['approval', 'approval.approved'], ['completed', 'hold.over_limits+plan.over_limits']]);
    expect([after(about(ids[2]!), P2), after(about(ids[3]!), P2)]).toEqual([[['expired', 'hold.expired']], [['expired', 'hold.expired']]]);
  });

  it('a later change of the principal key that can read the request gives the hold its real pseudonym again', async () => {
    let dead = '';
    const about = await story(async (g) => void (dead = await g.deadLetter()), [missing, keys([P3, P2, P1], ring(R2, [R1]))], async (g) => {
      expect(g.switched).toMatchObject({ recomputed: 1, notRecomputed: 0 });
      expect(await g.act(OPS, dead, { action: 'settle_done' })).toEqual({ ok: true, status: 'completed' });
    });
    expect(about(dead).at(-1)).toMatchObject({ phase: 'dead_letter', rulesFired: ['dead_letter.settled_done'], principalKey: expect.stringMatching(/^hmac-sha384:p3:/) });
  });
});

describe('the rule is never cut from a record that has more rules than it may keep', () => {
  const HITS = Array.from({ length: 16 }, (_, i) => `screen.${String(i).padStart(2, '0')}_${'x'.repeat(54)}`);

  it("a run whose answer the response hook marks with 16 rules: the record keeps 16 of the 18, this one second, and `cut` names them", async () => {
    let held = '';
    const riskEngine: RiskEngine = {
      name: 'screen',
      version: '1',
      evaluateCall: (ctx) => ({ decisionId: ctx.decisionId, policyHash: ctx.policyHash, engine: { name: 'screen', version: '1' }, outcome: 'allow', scores: {}, rulesFired: [] }),
      evaluateResponse: () => ({ scores: { injection: 0.9 }, rulesFired: HITS.map((id) => ({ id })) }),
    };
    const about = await story(async (g) => void (held = await refund(g, 1)), [keys([P2, P1], ring(R2)), keys([P2, P1], ring(R2, [R1]))], async (g) => {
      expect(await g.decide(BOB, held)).toEqual({ ok: true, status: 'executing' });
      await g.settled();
      expect((await g.record(held))!.status).toBe('completed');
    }, { riskEngine });
    const all = about(held);
    expect(all.at(-1)).toMatchObject({ phase: 'completed', principalKey: replaced(P2, all[0]!), rulesFired: ['hold.completed', RULE, ...HITS.slice(0, 14)], cut: ['rulesFired'], scores: { injection: 0.9 } });
  });

  it('a record over the size limit keeps its first 4 rules, this one second', () => {
    const named = recordedCaller(ring(P2), `hmac-sha384:p1:${'1'.repeat(96)}`, ['hold.completed', ...HITS]);
    const sized = (pad: number) =>
      buildCallerEvidence({
        ts: 1, phase: 'completed', decisionId: 'dec_1', ...named, role: 'agent', tool: 'issue_refund', argHash: null, outcome: 'allow',
        planId: null, holdId: 'hold_1', policyHash: `sha384:${'4'.repeat(96)}`, facts: { pad: 'x'.repeat(pad) },
      });
    const store = createMemoryStateStore();
    const record = sized(PERSISTED_LIMITS.recordBytes - committedBytesOf(store, sized(0)) + 1);
    expect(committedBytesOf(store, record)).toBe(PERSISTED_LIMITS.recordBytes + 1);
    const fitted = fitRecord(store, record, 'denied');
    expect(fitted.fits).toBe(true);
    expect(fitted.record).toMatchObject({ principalKey: named.principalKey, rulesFired: ['hold.completed', RULE, HITS[0], HITS[1]], cut: ['rulesFired'] });
  });
});

describe('the closing records of a switch of both keys', () => {
  it.each<[string, readonly [LoadedKey, ...LoadedKey[]]]>([
    ['loaded', [P2, P1]],
    ['not loaded', [P2]],
  ])('the old principal key %s: a run still going gets its uncertain record under it, its pseudonym as it was', async (_, principal) => {
    let running = '';
    const about = await story(
      async (g) => {
        g.hang('issue_refund');
        running = await refund(g, 1);
        expect(await g.decide(BOB, running)).toEqual({ ok: true, status: 'executing' });
        return g;
      },
      [keys(principal, ring(R1), ring(C2, [C1]))],
      async (g, first) => {
        first.release();
        expect(g.switched).toMatchObject({ unrecorded: 0 });
      },
      { rulebook: refunds({ handlerTimeoutMs: 600_000 }) },
    );
    const all = about(running);
    expect(all.at(-1)).toMatchObject({ phase: 'uncertain', rulesFired: ['hold.uncertain', 'hold.switch'], principalKey: all[0]!['principalKey'] });
  });

  it('a key that is not loaded makes no digest: the stored pseudonym is left, for the journal to refuse', () => {
    const stored = `hmac-sha384:p0:${'1'.repeat(96)}` as const;
    const empty = { ...ring(P1), active: { id: 'p1', key: new Uint8Array(0), checkValue: '' } };
    expect(recordedCaller(empty, stored, ['hold.uncertain'])).toEqual({ principalKey: stored, rulesFired: ['hold.uncertain'] });
    expect(recordedCaller(ring(P1), stored, ['hold.uncertain', 'hold.switch']).rulesFired).toEqual(['hold.uncertain', RULE, 'hold.switch']);
  });
});
