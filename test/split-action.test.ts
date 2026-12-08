/**
 * Split actions (red team RT-04; ADR-003 §3a): the cumulative window per
 * (person, tool, canonical target), one entry per element of an `each`
 * target, charged in the reservation batch. SP-1 to SP-4, GN-2 (per-element
 * targets), GN-3 (per-tool usage inside one plan).
 */
import { describe, expect, it } from 'vitest';
import type { StrictSchema } from '../src/canonical.js';
import { GENERIC_REFUSAL_TEXT, PLAN_HINT_TEXTS } from '../src/pipeline/refusals.js';
import type { PlanRecord } from '../src/plans/plan-store.js';
import { bucketWidth } from '../src/pipeline/rolling.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { quotaFixture, textOf } from './support/counting-upstream.js';
import type { QuotaFixture } from './support/counting-upstream.js';
import { testPrincipal } from './support/gate-harness.js';

const ALICE = testPrincipal({ subject: 'person-a', clientId: 'oauth-a1' });
const ALICE_2 = testPrincipal({ subject: 'person-a', clientId: 'oauth-a2' });
const BOB = testPrincipal({ subject: 'person-b' });

const SCHEMAS: Record<string, StrictSchema> = {
  refund: {
    type: 'object',
    properties: { invoice_id: { type: 'string' }, measure: { type: 'integer' } },
    required: ['invoice_id', 'measure'],
  },
  send_email: {
    type: 'object',
    properties: { to: { type: 'array', items: { type: 'string' } }, body: { type: 'string' } },
    required: ['to'],
  },
  delete_rows: {
    type: 'object',
    properties: { table: { type: 'string' }, limit: { type: 'integer' } },
    required: ['table', 'limit'],
  },
};

const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    refund: {
      needsPlan: true,
      effect: 'refund',
      measure: { arg: '/measure', unit: 'units' },
      target: { arg: '/invoice_id', canonicalise: ['trim', 'nfkc', 'casefold', 'stripLeadingZeros'], pattern: 'inv-[0-9]+' },
      hold: { approvalThreshold: 5000, windowSeconds: 3600, approverRole: 'lead' },
      handlerTimeoutMs: 5,
    },
    send_email: {
      needsPlan: true,
      effect: 'send email',
      measure: { arg: '/to', of: 'length', unit: 'recipients' },
      target: { arg: '/to', each: true, canonicalise: ['trim', 'nfkc', 'casefold'], capture: '[a-z0-9._%+-]*@([a-z0-9.-]+)', pattern: '^[a-z0-9.-]{1,253}$', onVariant: 'forward' },
      hold: { approvalThreshold: 50, approverRole: 'lead' },
    },
    delete_rows: {
      needsPlan: true,
      effect: 'delete rows',
      measure: { arg: '/limit', unit: 'rows' },
      target: { arg: '/table', canonicalise: ['trim', 'casefold'], pattern: '^[a-z_][a-z0-9_]{0,62}$' },
    },
  },
  planApproverRole: 'lead',
  planCaps: {
    '*': {
      tools: { refund: { calls: 10, measure: 100_000 }, send_email: { calls: 10, measure: 100 }, delete_rows: { calls: 5, measure: 500 } },
      maxExpiresInSeconds: 3600,
    },
  },
  rollingCaps: [{ id: 'email.daily', tools: ['send_email'], windowSeconds: 86_400, measure: 60 }],
};

const DEC = / \(decision dec_[A-Za-z0-9_-]{22}\)$/;
const plain = (text: string): string => text.replace(DEC, '');

const fixture = (): QuotaFixture => quotaFixture({ schemas: SCHEMAS, rulebook: RULEBOOK });

const planFor = async (f: QuotaFixture, principal: typeof ALICE, args: Record<string, unknown>): Promise<string> => {
  const reply = await f.declare(principal, { goal: 'g', ...args });
  expect(reply.status).toBe('approved');
  return reply.plan_handle as string;
};

/** The cumulative the approver sees for the last held call: its measure plus the window. */
const heldCumulative = (f: QuotaFixture): number => {
  const held = f.holds[f.holds.length - 1]!.call;
  return held.measure + Math.max(...held.usage!.target!.map((t) => t.usedInWindow));
};

describe('split actions', () => {
  it('SP-1: 4,500 + 4,500 on one invoice under one plan: the second call is held, and its facts show the cumulative 9,000', async () => {
    const f = fixture();
    const plan = await planFor(f, ALICE, { tools: ['refund'] });
    expect((await f.call(ALICE, 'refund', { invoice_id: 'inv-1', measure: 4500, plan_handle: plan })).outcome).toBe('allow');
    const second = await f.call(ALICE, 'refund', { invoice_id: 'inv-1', measure: 4500, plan_handle: plan });
    expect(second).toMatchObject({ stage: 8, outcome: 'hold', rulesFired: ['hold.threshold'] });
    expect(heldCumulative(f)).toBe(9000);
    expect(f.holds[0]!.call.usage!.target![0]!.hash).toMatch(/^hmac-sha/);
    // A held call reserves nothing and runs nothing.
    expect(f.upstream.effects).toHaveLength(1);
    expect(JSON.stringify(f.holds[0]!.call.usage)).not.toContain('inv-1');
  });

  it('SP-2: the same across two plans, and across two OAuth clients of one person; another person is separate', async () => {
    const f = fixture();
    const a = await planFor(f, ALICE, { tools: ['refund'] });
    const b = await planFor(f, ALICE, { tools: ['refund'] });
    const c = await planFor(f, ALICE_2, { tools: ['refund'] });
    const d = await planFor(f, BOB, { tools: ['refund'] });
    expect((await f.call(ALICE, 'refund', { invoice_id: 'inv-1', measure: 4500, plan_handle: a })).outcome).toBe('allow');
    expect((await f.call(ALICE, 'refund', { invoice_id: 'inv-1', measure: 4500, plan_handle: b })).outcome).toBe('hold');
    expect((await f.call(ALICE_2, 'refund', { invoice_id: 'inv-1', measure: 4500, plan_handle: c })).outcome).toBe('hold');
    expect(heldCumulative(f)).toBe(9000);
    expect((await f.call(BOB, 'refund', { invoice_id: 'inv-1', measure: 4500, plan_handle: d })).outcome).toBe('allow');
  });

  it('SP-2: parallel calls on one invoice cannot each pass the threshold check', async () => {
    const f = fixture();
    const plan = await planFor(f, ALICE, { tools: ['refund'] });
    const outcomes = await Promise.all(
      Array.from({ length: 20 }, () => f.call(ALICE, 'refund', { invoice_id: 'inv-7', measure: 4500, plan_handle: plan })),
    );
    expect(outcomes.filter((o) => o.outcome === 'allow')).toHaveLength(1);
    expect(outcomes.filter((o) => o.outcome === 'hold')).toHaveLength(19);
    expect(f.upstream.effects).toHaveLength(1);
  });

  it('SP-3: 4,500 on each of two invoices: neither is held; a call settled as not done after its window rolled over changes nothing current', async () => {
    const f = fixture();
    const plan = await planFor(f, ALICE, { tools: ['refund'] });
    expect((await f.call(ALICE, 'refund', { invoice_id: 'inv-1', measure: 4500, plan_handle: plan })).outcome).toBe('allow');
    expect((await f.call(ALICE, 'refund', { invoice_id: 'inv-2', measure: 4500, plan_handle: plan })).outcome).toBe('allow');

    // An uncertain call on INV-3, then the window rolls over.
    f.upstream.loseNext(1);
    const plan2 = await planFor(f, ALICE, { tools: ['refund'] });
    await f.call(ALICE, 'refund', { invoice_id: 'inv-3', measure: 4500, plan_handle: plan2 }, { operationId: 'op-sp3' });
    f.advance(3_600_000 + bucketWidth(3600));
    const plan3 = await planFor(f, ALICE, { tools: ['refund'] });
    expect((await f.call(ALICE, 'refund', { invoice_id: 'inv-3', measure: 4500, plan_handle: plan3 })).outcome).toBe('allow');
    // Settled as not done now: its charge was in a bucket that left the window, so the current 4,500 stays.
    expect(await f.quotas.release({ principal: ALICE, operationId: 'op-sp3', operator: 'ops' })).toBe(true);
    expect((await f.call(ALICE, 'refund', { invoice_id: 'inv-3', measure: 4500, plan_handle: plan3 })).outcome).toBe('hold');
    expect(heldCumulative(f)).toBe(9000);
    // The release did give the old plan its unit back.
    const plans: PlanRecord[] = [];
    for await (const [, entry] of f.memory.scan('plan/')) plans.push(entry.value as PlanRecord);
    expect(plans.map((p) => p.used.refund!.calls).sort()).toEqual([0, 1, 2]);
  });

  it("SP-4: spelling variants of one invoice are refused by default; with onVariant 'forward' the tool receives the canonical value and usage aggregates (D-18-38); a target outside the pattern is refused at stage 5", async () => {
    // Default (refuse): any spelling other than the canonical one gets the generic refusal at stage 5.
    const f = fixture();
    const plan = await planFor(f, ALICE, { tools: ['refund'] });
    expect((await f.call(ALICE, 'refund', { invoice_id: 'inv-42', measure: 4500, plan_handle: plan })).outcome).toBe('allow');
    for (const spelling of ['INV-0042', ' inv-042 ', 'ＩＮＶ－００４２']) {
      const refused = await f.call(ALICE, 'refund', { invoice_id: spelling, measure: 4500, plan_handle: plan });
      expect(refused).toMatchObject({ stage: 5, outcome: 'deny', rulesFired: ['target.variant'] });
      expect(plain(textOf(refused))).toBe(GENERIC_REFUSAL_TEXT);
    }
    // A plan naming INV-42 names the canonical inv-42.
    const named = await planFor(f, ALICE, { tools: ['refund'], targets: { refund: ['INV-42'] } });
    expect((await f.call(ALICE, 'refund', { invoice_id: 'inv-42', measure: 1, plan_handle: named })).outcome).toBe('allow');
    const bad = await f.call(ALICE, 'refund', { invoice_id: 'xyz', measure: 1, plan_handle: named });
    expect(bad).toMatchObject({ stage: 5, outcome: 'deny', rulesFired: ['target.pattern'] });
    expect(plain(textOf(bad))).toBe(GENERIC_REFUSAL_TEXT);
    // A plan naming a target outside the pattern is denied.
    expect(plain((await f.declare(ALICE, { goal: 'g', tools: ['refund'], targets: { refund: ['nope'] } })).text as string)).toBe('Plan denied.');
    expect(f.upstream.effects).toHaveLength(2);

    // onVariant 'forward': every spelling shares one window, matches a plan naming INV-42, and the tool gets 'inv-42'.
    const forwarding: Rulebook = { ...RULEBOOK, tools: { ...RULEBOOK.tools, refund: { ...RULEBOOK.tools.refund!, target: { ...RULEBOOK.tools.refund!.target!, onVariant: 'forward' } } } };
    for (const spelling of [' inv-042 ', 'ＩＮＶ－００４２']) {
      const g = quotaFixture({ schemas: SCHEMAS, rulebook: forwarding });
      const p = await planFor(g, ALICE, { tools: ['refund'], targets: { refund: ['INV-42'] } });
      expect((await g.call(ALICE, 'refund', { invoice_id: 'INV-0042', measure: 4500, plan_handle: p })).outcome).toBe('allow');
      expect((await g.call(ALICE, 'refund', { invoice_id: spelling, measure: 4500, plan_handle: p })).outcome).toBe('hold');
      expect(heldCumulative(g)).toBe(9000);
      expect(g.holds[0]!.call.canonicalArgs).toBe('{"invoice_id":"inv-42","measure":4500}');
      expect(g.upstream.effects.map((e) => e.args)).toEqual(['{"invoice_id":"inv-42","measure":4500}']);
    }
  });

  it("GN-2: send_email to [plan domain, outsider] is 'not in the plan'; 60 recipients split 3 x 20 to one domain trips the per-element threshold", async () => {
    const f = fixture();
    const plan = await planFor(f, ALICE, { tools: ['send_email'], targets: { send_email: ['@example.com', '@partner.org'] } });
    const mixed = await f.call(ALICE, 'send_email', { to: ['a@example.com', 'b@outsider.net'], plan_handle: plan });
    expect(plain(textOf(mixed))).toBe(PLAN_HINT_TEXTS.not_in_plan);
    expect(f.upstream.effects).toEqual([]);

    const twenty = (domain: string, from: number): string[] => Array.from({ length: 20 }, (_, i) => `u${from + i}@${domain}`);
    const big = await planFor(f, BOB, { tools: ['send_email'] });
    expect((await f.call(BOB, 'send_email', { to: twenty('Example.com', 0), plan_handle: big })).outcome).toBe('allow');
    expect((await f.call(BOB, 'send_email', { to: twenty('example.com', 20), plan_handle: big })).outcome).toBe('allow');
    expect((await f.call(BOB, 'send_email', { to: twenty('EXAMPLE.COM', 40), plan_handle: big })).outcome).toBe('hold');
    expect(heldCumulative(f)).toBe(60);
    expect(f.upstream.effects).toHaveLength(2);

    // Per element: a call to two domains is judged by each domain's own window.
    const g = fixture();
    const p = await planFor(g, ALICE, { tools: ['send_email'] });
    for (let i = 0; i < 2; i += 1) {
      expect((await g.call(ALICE, 'send_email', { to: twenty('example.com', i * 20), plan_handle: p })).outcome).toBe('allow');
    }
    // A new domain alone is not held: its window starts at 0.
    const fresh = Array.from({ length: 11 }, (_, i) => `v${i}@other.org`);
    const other = await planFor(g, BOB, { tools: ['send_email'] });
    expect((await g.call(BOB, 'send_email', { to: fresh, plan_handle: other })).outcome).toBe('allow');
    // 10 more to example.com and 1 to other.org: example.com's 40 + 11 > 50 holds.
    const held = await g.call(ALICE, 'send_email', { to: [...twenty('example.com', 40).slice(0, 10), 'x@other.org'], plan_handle: p });
    expect(held.outcome).toBe('hold');
    const entries = g.holds[0]!.call.usage!.target!;
    expect(entries.map((t) => t.usedInWindow).sort((x, y) => x - y)).toEqual([0, 40]);
    expect(heldCumulative(g)).toBe(51);
  });

  it('GN-3: one plan for delete_rows and send_email: 400 rows never use the recipient allowance', async () => {
    const f = fixture();
    const plan = await planFor(f, ALICE, { tools: ['delete_rows', 'send_email'] });
    expect((await f.call(ALICE, 'delete_rows', { table: 'logs', limit: 400, plan_handle: plan })).outcome).toBe('allow');
    expect((await f.call(ALICE, 'send_email', { to: ['a@example.com', 'b@example.com'], plan_handle: plan })).outcome).toBe('allow');
    const plans: PlanRecord[] = [];
    for await (const [, entry] of f.memory.scan('plan/')) plans.push(entry.value as PlanRecord);
    expect(plans[0]!.used).toEqual({ delete_rows: { calls: 1, measure: 400 }, send_email: { calls: 1, measure: 2 } });
    // The daily email cap (60 recipients) counts recipients only: 58 more fit, a 59th does not.
    const to = (domain: string, n: number): string[] => Array.from({ length: n }, (_, i) => `u${i}@${domain}`);
    for (const [domain, n] of [['d1.com', 20], ['d2.com', 20], ['d3.com', 18]] as const) {
      expect((await f.call(ALICE, 'send_email', { to: to(domain, n), plan_handle: plan })).outcome).toBe('allow');
    }
    expect((await f.call(ALICE, 'send_email', { to: ['z@d4.com'], plan_handle: plan })).rulesFired).toEqual(['quota.rolling_cap']);
    expect(f.upstream.effects).toHaveLength(5);
  });
});
