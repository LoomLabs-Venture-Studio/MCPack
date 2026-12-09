/**
 * Admission limits (ADR-003 §3; D-18-18; RT-15): FL-1 (one person's flood is
 * bounded per limit), FL-2 (the deployment-wide bound, stated before the
 * run), DI-5 (the fourth above-cap request in 24 hours, through a second
 * OAuth client of the same person, is denied), DI-6 (FU-12: unused
 * auto-approved plans), DI-7 (FU-16: per-role limits).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import type { StrictSchema } from '../src/canonical.js';
import type { Principal } from '../src/contracts.js';
import { MCPackEngine } from '../src/core.js';
import { createGate } from '../src/gate.js';
import type { Gate } from '../src/gate.js';
import {
  admit,
  EMPTY_DEPLOYMENT,
  EMPTY_USER,
  isUnusedBurst,
  limitsFor,
  PLAN_HOLD_MIN_COUNT_MS,
  pruneDeployment,
  pruneUser,
} from '../src/plans/admission.js';
import { snapshotRoleConfig } from '../src/roles.js';
import { createPlanStore } from '../src/plans/plan-store.js';
import type { NormalisedRulebook, Rulebook } from '../src/rulebook/types.js';
import type { RiskEngine } from '../src/engine/risk-engine.js';
import { DEFAULT_ADMISSION } from '../src/rulebook/types.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import { createGateClock, createMemoryStateStore } from '../src/state/memory-store.js';
import type { MemoryStateStore } from '../src/state/memory-store.js';
import type { CallerEvidenceRecord } from '../src/state/store.js';
import { testRing } from './support/counting-upstream.js';
import { testPrincipal } from './support/gate-harness.js';

const SCHEMAS: Record<string, StrictSchema> = {
  delete_rows: { type: 'object', properties: { table: { type: 'string' }, rows: { type: 'integer' } }, required: ['table', 'rows'] },
};
const NAMES = Object.keys(SCHEMAS);
const ROLES = { agent: { tools: NAMES }, service: { tools: NAMES }, lead: { tools: '*' as const } };
const BASE: Rulebook = {
  version: 1,
  tools: { delete_rows: { needsPlan: true, measure: { arg: 'rows', unit: 'rows' } } },
  planApproverRole: 'lead',
  planCaps: {
    '*': { tools: { delete_rows: { calls: 5, measure: 100 } }, maxExpiresInSeconds: 3600 },
    service: { tools: {}, maxExpiresInSeconds: 3600, aboveCapPerDay: 5 },
  },
};

const engines: MCPackEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.destroy();
  vi.useRealTimers();
});

function fixture(rulebook: Rulebook = BASE, roleOf: (p: Principal) => string = () => 'agent', unusedBurst?: { count: number; windowMs: number }) {
  const { backend, toolDefinitions } = createBuildBackend(
    NAMES.map((name) => ({ name, inputSchema: SCHEMAS[name] as BuildToolDefinition['inputSchema'], handler: () => `ran ${name}` })),
  );
  const roles = snapshotRoleConfig(ROLES, NAMES, { mode: 'enforce', allowAll: false });
  const rb = normaliseRulebook(rulebook, { tools: toolDefinitions, roles, mode: 'enforce', keys: true, warn: () => undefined });
  const engine = new MCPackEngine(toolDefinitions, { roles });
  engines.push(engine);
  // The gate runs on the store's gate clock (R1-B-7); reading Date.now late lets the tests move it with fake timers.
  const store = createMemoryStateStore({ clock: createGateClock({ wall: () => Date.now() }) });
  const gate: Gate = createGate({
    engine, roles, roleOf, backend, toolNames: new Set(NAMES), serverInfo: { name: 'admission-test', version: '0' },
    schemas: new Map(Object.entries(SCHEMAS)), rulebook: rb, policyHash: policyHash(rb), store, unusedBurst,
  });
  const signal = new AbortController().signal;
  return {
    gate,
    store,
    declare: (principal: Principal, args: unknown): Promise<CallToolResult> => gate.callTool(principal, 'declare_intent', args, signal),
    call: (principal: Principal, args: Record<string, unknown>): Promise<CallToolResult> => gate.callTool(principal, 'delete_rows', args, signal),
  };
}

const textOf = (r: CallToolResult): string => (r.content[0] as { text: string }).text;
const statusOf = (r: CallToolResult): string => (r.isError === true ? 'denied' : (JSON.parse(textOf(r)) as { status: string }).status);
const WITHIN = { goal: 'g', tools: ['delete_rows'] };
const ABOVE = { goal: 'g', tools: ['delete_rows'], limits: { delete_rows: { max_calls: 6 } } };

async function count(store: MemoryStateStore, prefix: string): Promise<number> {
  let n = 0;
  for await (const _ of store.scan(prefix)) n += 1;
  return n;
}

async function evidenceRules(store: MemoryStateStore): Promise<string[]> {
  const rules: string[] = [];
  for await (const [, entry] of store.scan('evidence/')) rules.push(...(entry.value as CallerEvidenceRecord).rulesFired);
  return rules;
}

const withAdmission = (admission: NonNullable<Rulebook['admission']>): Rulebook => ({ ...BASE, admission });

describe('admission limits', () => {
  it('FL-1: one person\'s flood is bounded by the open-plan limit and the rate limit; refusals create nothing, take rate tokens and name the limit', async () => {
    // Bound stated before the run: 4 open plans per person, a burst of 6.
    const OPEN = 4;
    const { declare, store, gate } = fixture(withAdmission({ openPlans: OPEN, pendingHolds: 8, perMinute: 60, burst: 6, deploymentWide: 100 }));
    vi.useFakeTimers({ toFake: ['Date'] });
    const me = testPrincipal({ subject: 'flood' });
    const answers: string[] = [];
    for (let i = 0; i < 50; i++) answers.push(statusOf(await declare(me, WITHIN)));
    expect(answers.filter((a) => a === 'approved')).toHaveLength(OPEN);
    expect(await count(store, 'plan/')).toBe(OPEN);
    expect(answers.slice(OPEN).every((a) => a === 'denied')).toBe(true);
    // Refusals take tokens too (R1-B-15): the two left after the four plans go to open-limit refusals, then the
    // rate refuses. Every refusal is recorded (board Q2 (a), which replaces R1-B-15's limit on recording; 19-05).
    const rules = await evidenceRules(store);
    expect(rules.filter((r) => r === 'plan.open_limit')).toHaveLength(2);
    expect(rules.filter((r) => r === 'plan.rate_limit')).toHaveLength(44);
    expect(gate.planMetrics().refusals).toMatchObject({ 'plan.open_limit': 2, 'plan.rate_limit': 44 });

    // The rate limit: a fresh person with a high open limit gets the burst, then is refused.
    const rate = fixture(withAdmission({ openPlans: 100, pendingHolds: 8, perMinute: 60, burst: 6, deploymentWide: 100 }));
    const t0 = Date.now();
    const out: string[] = [];
    for (let i = 0; i < 10; i++) out.push(statusOf(await rate.declare(me, WITHIN)));
    expect(out.filter((a) => a === 'approved')).toHaveLength(6);
    expect(await evidenceRules(rate.store)).toContain('plan.rate_limit');
    // One second refills one token at 60 a minute.
    vi.setSystemTime(t0 + 1000);
    expect(statusOf(await rate.declare(me, WITHIN))).toBe('approved');
    expect(statusOf(await rate.declare(me, WITHIN))).toBe('denied');
  });

  it('FL-2: the deployment-wide bound holds across many people, holds and plans counted together', async () => {
    // Bound stated before the run: at most 10 open plans and pending holds, deployment-wide.
    const BOUND = 10;
    const { declare, store } = fixture(withAdmission({ openPlans: 32, pendingHolds: 32, perMinute: 60, burst: 20, deploymentWide: BOUND }));
    for (let p = 0; p < 12; p++) {
      const person = testPrincipal({ subject: `p${p}` });
      await declare(person, p % 3 === 0 ? ABOVE : WITHIN);
      await declare(person, WITHIN);
    }
    const plans = await count(store, 'plan/');
    const holds = await count(store, 'hold/');
    expect(plans + holds).toBeLessThanOrEqual(BOUND);
    expect(plans + holds).toBeGreaterThanOrEqual(BOUND - 1);
    expect(await evidenceRules(store)).toContain('plan.deployment_limit');
  });

  it('DI-5: the fourth above-cap request in 24 hours by one person, through a second OAuth client, is Plan denied, creates no hold and raises the alert', async () => {
    const { declare, store, gate } = fixture();
    const first = testPrincipal({ subject: 'alice', clientId: 'client-a' });
    const second = testPrincipal({ subject: 'alice', clientId: 'client-b' });
    expect(first.budgetKey).not.toBe(second.budgetKey);
    expect(first.userKey).toBe(second.userKey);
    expect([await declare(first, ABOVE), await declare(first, ABOVE), await declare(second, ABOVE)].map(statusOf)).toEqual(['held', 'held', 'held']);
    const fourth = await declare(second, ABOVE);
    expect(textOf(fourth)).toMatch(/^Plan denied\. \(decision dec_[A-Za-z0-9_-]{22}\)$/);
    expect(await count(store, 'hold/')).toBe(3);
    expect(await evidenceRules(store)).toContain('plan.above_cap_limit');
    expect(gate.planMetrics().refusals['plan.above_cap_limit']).toBe(1);
    // A plan within the caps still works, and the window rolls after 24 hours.
    expect(statusOf(await declare(second, WITHIN))).toBe('approved');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 24 * 3600 * 1000 + 1);
    expect(statusOf(await declare(second, ABOVE))).toBe('held');
  });

  it('PH-5 (extended): a plan hold whose plan expires after 1 second still counts toward the pending-hold limit for 15 minutes', async () => {
    const { declare } = fixture(withAdmission({ openPlans: 32, pendingHolds: 2, perMinute: 60, burst: 20, deploymentWide: 100 }));
    const me = testPrincipal({ subject: 'short' });
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = Date.now();
    const short = { ...ABOVE, expires_in_seconds: 1 };
    expect(statusOf(await declare(me, short))).toBe('held');
    expect(statusOf(await declare(me, short))).toBe('held');
    vi.setSystemTime(t0 + 2000);
    expect(statusOf(await declare(me, short))).toBe('denied'); // pending-hold limit, though both plans expired
    vi.setSystemTime(t0 + PLAN_HOLD_MIN_COUNT_MS + 1);
    expect(statusOf(await declare(me, short))).toBe('held');
  });

  it('DI-6: auto-approved plans that expire unused raise plan.unused_burst evidence and the metric once per burst; used plans do not count', async () => {
    const { declare, call, store, gate } = fixture(BASE, () => 'agent', { count: 3, windowMs: 3600_000 });
    const me = testPrincipal({ subject: 'bursty' });
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = Date.now();
    const handles: string[] = [];
    for (let i = 0; i < 4; i++) {
      handles.push((JSON.parse(textOf(await declare(me, { ...WITHIN, expires_in_seconds: 1 }))) as { plan_handle: string }).plan_handle);
    }
    // One of the four is used, so only three expire unused.
    expect(textOf(await call(me, { table: 't', rows: 1, plan_handle: handles[0] }))).toBe('ran delete_rows');
    vi.setSystemTime(t0 + 5000);
    expect(statusOf(await declare(me, WITHIN))).toBe('approved');
    expect(gate.planMetrics().unusedBursts).toBe(1);
    expect((await evidenceRules(store)).filter((r) => r === 'plan.unused_burst')).toHaveLength(1);
    // The burst was cleared: the next declare raises nothing.
    expect(statusOf(await declare(me, WITHIN))).toBe('approved');
    expect(gate.planMetrics().unusedBursts).toBe(1);
  });

  it('DI-6: a burst found while a limit refuses is still recorded', async () => {
    const { declare, store, gate } = fixture(
      withAdmission({ openPlans: 32, pendingHolds: 32, perMinute: 60, burst: 3, deploymentWide: 100 }),
      () => 'agent',
      { count: 3, windowMs: 3600_000 },
    );
    const me = testPrincipal({ subject: 'bursty2' });
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = Date.now();
    for (let i = 0; i < 3; i++) await declare(me, { ...WITHIN, expires_in_seconds: 1 });
    vi.setSystemTime(t0 + 1500); // the plans expired; the bucket has 1.5 tokens
    expect(statusOf(await declare(me, WITHIN))).toBe('approved');
    expect(gate.planMetrics().unusedBursts).toBe(1);
    expect(statusOf(await declare(me, WITHIN))).toBe('denied'); // rate
    expect((await evidenceRules(store)).filter((r) => r === 'plan.unused_burst')).toHaveLength(1);
  });

  it('DI-7: per-role limits (FU-16): a role\'s aboveCapPerDay and admission overrides apply to that role only', async () => {
    const rulebook = withAdmission({
      ...DEFAULT_ADMISSION,
      perRole: { service: { openPlans: 2 } },
    });
    const roleOf = (p: Principal): string => (p.subject.startsWith('svc') ? 'service' : 'agent');
    const { declare } = fixture(rulebook, roleOf);
    const agent = testPrincipal({ subject: 'agent-x' });
    const svc = testPrincipal({ subject: 'svc-1' });
    const svc2 = testPrincipal({ subject: 'svc-2' });
    const agentAnswers: string[] = [];
    for (let i = 0; i < 4; i++) agentAnswers.push(statusOf(await declare(agent, ABOVE)));
    expect(agentAnswers).toEqual(['held', 'held', 'held', 'denied']);
    // service: aboveCapPerDay 5, but only 2 open plans.
    expect([await declare(svc, ABOVE), await declare(svc, ABOVE), await declare(svc, ABOVE)].map(statusOf)).toEqual(['held', 'held', 'denied']);
    // service's table lists no tools: delete_rows falls back to '*'.
    expect(statusOf(await declare(svc2, WITHIN))).toBe('approved');
    expect(limitsFor(normaliseRulebook(rulebook, { tools: [{ name: 'delete_rows', inputSchema: SCHEMAS.delete_rows! as never }], roles: snapshotRoleConfig(ROLES, NAMES, { mode: 'enforce', allowAll: false }), mode: 'enforce', keys: true, warn: () => undefined }), 'service')).toMatchObject({ openPlans: 2, aboveCapPerDay: 5 });
  });
});

describe('admission: the pure functions', () => {
  it('limitsFor without a rulebook is the defaults with three above-cap requests a day', () => {
    expect(limitsFor(undefined, 'any')).toEqual({ ...DEFAULT_ADMISSION, aboveCapPerDay: 3 });
  });

  it('pruneUser drops what no longer counts and collects unused auto plans inside the window only', () => {
    const now = 10_000_000;
    const user = {
      ...EMPTY_USER,
      open: [
        { key: 'a', expiresAt: now + 1, auto: true },
        { key: 'b', expiresAt: now - 1, auto: true },
        { key: 'c', expiresAt: now - 1, auto: false },
        { key: 'd', expiresAt: now - 10_000, auto: true },
        { key: 'e', expiresAt: now - 1, auto: true },
      ],
      holds: [now - 1, now + 1],
      aboveCap: [now - 25 * 3600 * 1000, now],
      unused: [now - 10_000, now - 1],
    };
    const pruned = pruneUser(user, now, (key) => key === 'e', { count: 2, windowMs: 5000 });
    expect(pruned.open.map((e) => e.key)).toEqual(['a']);
    expect(pruned.holds).toEqual([now + 1]);
    expect(pruned.aboveCap).toEqual([now]);
    expect(pruned.unused).toEqual([now - 1, now - 1]);
    expect(isUnusedBurst(pruned, { count: 2, windowMs: 5000 })).toBe(true);
  });

  it('pruneDeployment counts live buckets only; admit refuses past the deployment bound counting a hold twice', () => {
    const now = 3600_000 * 5;
    const deployment = pruneDeployment({ buckets: { [String(now)]: 4, [String(now + 3600_000)]: 3 } }, now);
    expect(deployment.count).toBe(3);
    const limits = { ...DEFAULT_ADMISSION, deploymentWide: 4, aboveCapPerDay: 3 };
    expect(admit(EMPTY_USER, deployment, limits, { key: 'k', expiresAt: now + 1, held: true, aboveCap: true, now })).toEqual({ ok: false, rule: 'plan.deployment_limit' });
    const ok = admit(EMPTY_USER, pruneDeployment(EMPTY_DEPLOYMENT, now), limits, { key: 'k', expiresAt: now + 1, held: false, aboveCap: false, now });
    expect(ok.ok).toBe(true);
  });
});

// ─── Review round 1, batch B (R1-B) ─────────────────────────────────────────────

const normalised = (rulebook: Rulebook): NormalisedRulebook =>
  normaliseRulebook(rulebook, {
    tools: [{ name: 'delete_rows', inputSchema: SCHEMAS.delete_rows! as never }],
    roles: snapshotRoleConfig(ROLES, NAMES, { mode: 'enforce', allowAll: false }),
    mode: 'enforce',
    keys: true,
    warn: () => undefined,
  });

/** A plan store over its own store and gate time, with a commit that can be made to conflict. */
function planStoreFixture(opts: { riskEngine?: RiskEngine; unusedBurst?: { count: number; windowMs: number } } = {}) {
  let throws = 0;
  let time = Date.UTC(2026, 11, 7, 12);
  const memory = createMemoryStateStore({ clock: createGateClock({ wall: () => time }) });
  let conflicts = 0;
  const store: MemoryStateStore = {
    durability: memory.durability,
    sharing: memory.sharing,
    clock: memory.clock,
    open: () => memory.open(),
    get: (key, o) => memory.get(key, o),
    scan: (prefix, o) => memory.scan(prefix, o),
    close: () => memory.close(),
    commit: (batch, o) => {
      if (throws > 0) {
        throws -= 1;
        return Promise.reject(new Error('store down'));
      }
      if (conflicts > 0) {
        conflicts -= 1;
        return Promise.resolve({ ok: false, conflict: 'version:admission/user/x' });
      }
      return memory.commit(batch, o);
    },
  };
  const rb = normalised(BASE);
  const ring = testRing();
  const plans = createPlanStore({
    store, contentKey: () => ring, rulebook: rb, policyHash: policyHash(rb), isVisible: () => true, toolNames: new Set(NAMES),
    riskEngine: opts.riskEngine, unusedBurst: opts.unusedBurst, now: () => time,
  });
  let n = 0;
  return {
    plans,
    store,
    policy: policyHash(rb),
    now: () => time,
    advance: (ms: number) => {
      time += ms;
    },
    conflictNext: (count: number) => {
      conflicts = count;
    },
    throwNext: (count: number) => {
      throws = count;
    },
    declare: (principal: Principal, args: unknown) =>
      plans.declare({ decisionId: `dec_${String(n++).padStart(22, '0')}`, principal, role: 'agent', args }),
  };
}

describe('review round 1 (R1-B)', () => {
  it('R1-B-8: a role table without aboveCapPerDay takes the "*" table\'s value, not the default 3', () => {
    const base = normalised({
      ...BASE,
      planCaps: {
        '*': { tools: { delete_rows: { calls: 5, measure: 100 } }, maxExpiresInSeconds: 3600, aboveCapPerDay: 0 },
        service: { tools: {}, maxExpiresInSeconds: 3600, aboveCapPerDay: 5 },
      },
    });
    // A role table as the rulebook wrote it, without aboveCapPerDay.
    const { aboveCapPerDay: _set, ...unset } = base.planCaps.service!;
    const rb = { ...base, planCaps: { ...base.planCaps, ops: unset } } as unknown as NormalisedRulebook;
    expect(limitsFor(rb, 'ops').aboveCapPerDay).toBe(0);
    expect(limitsFor(rb, 'agent').aboveCapPerDay).toBe(0);
    expect(limitsFor(rb, 'service').aboveCapPerDay).toBe(5);
    const { aboveCapPerDay: _star, ...bareStar } = base.planCaps['*']!;
    const none = { ...base, planCaps: { '*': bareStar } } as unknown as NormalisedRulebook;
    expect(limitsFor(none, 'agent').aboveCapPerDay).toBe(3);
  });

  it('R1-B-10: engine holds within the caps do not use the above-cap budget; only plans above the caps do', async () => {
    const reviewing: RiskEngine = {
      name: 'review', version: '1',
      evaluateCall: () => {
        throw new Error('unused');
      },
      evaluatePlan: (ctx) => {
        const hold = ctx.request.goal === 'review';
        return {
          outcome: hold ? 'hold' : 'allow', decisionId: ctx.decisionId, policyHash: ctx.policyHash,
          engine: { name: 'review', version: '1' }, scores: {}, rulesFired: [], ...(hold ? { hold: { reason: 'review' } } : {}),
        };
      },
    };
    const f = planStoreFixture({ riskEngine: reviewing });
    const me = testPrincipal({ subject: 'engine-held' });
    const answers: string[] = [];
    for (let i = 0; i < 4; i++) answers.push(statusOf(await f.declare(me, { goal: 'review', tools: ['delete_rows'] })));
    expect(answers).toEqual(['held', 'held', 'held', 'held']);
    const above: string[] = [];
    for (let i = 0; i < 4; i++) above.push(statusOf(await f.declare(me, ABOVE)));
    expect(above).toEqual(['held', 'held', 'held', 'denied']);
    expect(f.plans.metrics().refusals['plan.above_cap_limit']).toBe(1);
  });

  it('R1-B-11: a used plan is still known as used when the declare that prunes it retries its batch', async () => {
    const f = planStoreFixture({ unusedBurst: { count: 1, windowMs: 3600_000 } });
    const me = testPrincipal({ subject: 'retrying' });
    const handle = (JSON.parse(textOf(await f.declare(me, { ...WITHIN, expires_in_seconds: 1 }))) as { plan_handle: string }).plan_handle;
    const used = await f.plans.check({
      handle, principal: me, role: 'agent', tool: 'delete_rows', args: { table: 't', rows: 1 }, measure: 1, policyHash: f.policy, now: f.now(),
    });
    expect(used.ok).toBe(true);
    f.advance(2000);
    // The first batch of the next declare conflicts; its retry prunes the expired plan again.
    f.conflictNext(1);
    expect(statusOf(await f.declare(me, WITHIN))).toBe('approved');
    expect(f.plans.metrics().unusedBursts).toBe(0);
    expect((await evidenceRules(f.store)).filter((r) => r === 'plan.unused_burst')).toEqual([]);
  });

  it('R1-B-15, Q2 (a): refused declares take creation-rate tokens; every refusal writes its record, past the rate too', async () => {
    // A burst of 6: refusals use up the rate (R1-B-15, kept), but each of the N refusals is recorded (board Q2 (a); 19-05).
    const N = 100;
    const { declare, store, gate } = fixture(withAdmission({ openPlans: 100, pendingHolds: 8, perMinute: 60, burst: 6, deploymentWide: 100 }));
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = Date.now();
    const me = testPrincipal({ subject: 'refused-flood' });
    for (let i = 0; i < N; i++) expect(statusOf(await declare(me, { goal: 'g', tools: [] }))).toBe('denied');
    const records: CallerEvidenceRecord[] = [];
    for await (const [, entry] of store.scan('evidence/')) records.push(entry.value as CallerEvidenceRecord);
    expect(records).toHaveLength(N);
    expect(new Set(records.map((e) => e.decisionId)).size).toBe(N);
    for (const e of records) expect(e).toMatchObject({ phase: 'plan', outcome: 'deny', tool: 'declare_intent', rulesFired: ['plan.invalid_request'] });
    expect(gate.planMetrics().refusals['plan.invalid_request']).toBe(N);
    // The refusals used the bucket: a valid request is over the rate until a token refills.
    expect(statusOf(await declare(me, WITHIN))).toBe('denied');
    vi.setSystemTime(t0 + 1000);
    expect(statusOf(await declare(me, WITHIN))).toBe('approved');
    // Another person has their own bucket.
    expect(statusOf(await declare(testPrincipal({ subject: 'someone-else' }), WITHIN))).toBe('approved');
  });
});

describe('review round 1 (R1-B): refusal batches', () => {
  it('R1-B-15: a refusal batch that conflicts is retried once on fresh state; one the store fails still answers Plan denied', async () => {
    const f = planStoreFixture();
    const me = testPrincipal({ subject: 'conflicted' });
    for (let i = 0; i < 3; i++) expect(statusOf(await f.declare(me, ABOVE))).toBe('held');
    // The above-cap refusal's batch conflicts, then commits: one evidence record.
    f.conflictNext(1);
    expect(statusOf(await f.declare(me, ABOVE))).toBe('denied');
    // A store that fails the refusal's batch: the same answer, nothing recorded.
    f.throwNext(1);
    expect(statusOf(await f.declare(me, ABOVE))).toBe('denied');
    expect((await evidenceRules(f.store)).filter((r) => r === 'plan.above_cap_limit')).toHaveLength(1);
    // The same before admission: an invalid request whose batch conflicts, then one the store fails.
    f.conflictNext(1);
    expect(statusOf(await f.declare(me, { goal: 'g', tools: [] }))).toBe('denied');
    f.throwNext(1);
    expect(statusOf(await f.declare(me, { goal: 'g', tools: [] }))).toBe('denied');
    expect((await evidenceRules(f.store)).filter((r) => r === 'plan.invalid_request')).toHaveLength(1);
    expect(f.plans.metrics().refusals).toMatchObject({ 'plan.above_cap_limit': 3, 'plan.invalid_request': 2 });
  });
});

// ─── Review round 1, batch C (R1-C) ─────────────────────────────────────────────

describe('review round 1 (R1-C)', () => {
  it('R1-C-2: through normaliseRulebook, a role table without aboveCapPerDay takes the "*" value (R1-B-8 end to end)', () => {
    const rb = normalised({
      ...BASE,
      planCaps: {
        '*': { tools: { delete_rows: { calls: 5, measure: 100 } }, maxExpiresInSeconds: 3600, aboveCapPerDay: 0 },
        service: { tools: {}, maxExpiresInSeconds: 3600 },
      },
    });
    // Validation leaves the role table's field unset instead of filling the default 3.
    expect(Object.hasOwn(rb.planCaps.service!, 'aboveCapPerDay')).toBe(false);
    expect(rb.planCaps['*']!.aboveCapPerDay).toBe(0);
    expect(limitsFor(rb, 'service').aboveCapPerDay).toBe(0);
    expect(limitsFor(rb, 'agent').aboveCapPerDay).toBe(0);
    // With neither table setting it, the default 3 ('*' carries it).
    const bare = normalised({ ...BASE, planCaps: { '*': { tools: {}, maxExpiresInSeconds: 3600 }, service: { tools: {}, maxExpiresInSeconds: 3600 } } });
    expect(bare.planCaps['*']!.aboveCapPerDay).toBe(3);
    expect(limitsFor(bare, 'service').aboveCapPerDay).toBe(3);
    // Without a '*' table, a role table that omits it gets the default 3 too.
    const roleOnly = normalised({ ...BASE, planCaps: { service: { tools: {}, maxExpiresInSeconds: 3600 } } });
    expect(limitsFor(roleOnly, 'service').aboveCapPerDay).toBe(3);
  });
});
