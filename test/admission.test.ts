/**
 * Admission limits (ADR-003 §3; D-18-18; RT-15): FL-1 (one person's flood is
 * bounded per limit), FL-2 (the deployment-wide bound, stated before the
 * run), DI-5 (the fourth above-cap request in 24 hours, through a second
 * OAuth client of the same person, is denied), DI-6 (FU-12: unused
 * auto-approved plans), DI-7 (FU-16: per-role limits); and the worst-case
 * held call (draft §7, 20-07a): held or refused at admission, never by the
 * journal writer.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import { canonicalise } from '../src/canonical.js';
import type { StrictSchema } from '../src/canonical.js';
import { PERSISTED_LIMITS } from '../src/contracts.js';
import type { Principal } from '../src/contracts.js';
import { MCPackEngine } from '../src/core.js';
import { createGate } from '../src/gate.js';
import type { Gate } from '../src/gate.js';
import { admitPrincipal } from '../src/identity/limits.js';
import {
  admit,
  EMPTY_DEPLOYMENT,
  EMPTY_USER,
  isUnusedBurst,
  limitsFor,
  mergeAdmission,
  PLAN_HOLD_MIN_COUNT_MS,
  pruneCarried,
  pruneDeployment,
  pruneUser,
  USER_ADMISSION_PREFIX,
  WATCH_DEPLOYMENT_ADMISSION_KEY,
  WATCH_USER_ADMISSION_PREFIX,
  withMergedBalance,
} from '../src/plans/admission.js';
import type { UserAdmission } from '../src/plans/admission.js';
import { snapshotRoleConfig } from '../src/roles.js';
import { admissionKeyOfPerson, carriedAdmission, createPlanStore, personDigest, userAdmissionKeyOf } from '../src/plans/plan-store.js';
import type { NormalisedRulebook, Rulebook } from '../src/rulebook/types.js';
import type { RiskEngine } from '../src/engine/risk-engine.js';
import { DEFAULT_ADMISSION } from '../src/rulebook/types.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import { createGateClock, createMemoryStateStore } from '../src/state/memory-store.js';
import type { MemoryStateStore } from '../src/state/memory-store.js';
import { evidenceKey, recordBytesOf, UNCHAINED } from '../src/state/records.js';
import type { CallerEvidenceRecord } from '../src/state/store.js';
import type { CallHoldRecord } from '../src/holds/hold-store.js';
import { testRing } from './support/counting-upstream.js';
import { testPrincipal } from './support/gate-harness.js';
import { ALICE, BOB, journalHome, json, key, ring, RULEBOOK as JOURNAL_RULEBOOK, startGate } from './support/journal-gate.js';
import type { GateKeys, JournalGate } from './support/journal-gate.js';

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
    mode: 'enforce',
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
    const rate = fixture(withAdmission({ openPlans: 50, pendingHolds: 8, perMinute: 60, burst: 6, deploymentWide: 100 }));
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
    expect(first.quotaKey).not.toBe(second.quotaKey);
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
    getMany: memory.getMany,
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
    mode: 'enforce',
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

  it('R1-B-10: engine holds within the caps do not count toward the above-cap limit; only plans above the caps do', async () => {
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
    const { declare, store, gate } = fixture(withAdmission({ openPlans: 50, pendingHolds: 8, perMinute: 60, burst: 6, deploymentWide: 100 }));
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
    // Each refused request counts once, however often its batch was tried.
    expect(f.plans.metrics().refusals).toMatchObject({ 'plan.above_cap_limit': 2, 'plan.invalid_request': 2 });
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

// ─── The worst-case held call (draft §7; 20-07a, Task 3) ───────────────────────

/**
 * Draft §7: the identity limits bound what a principal stores; they don't
 * guarantee that a call can be held. A held call needs its sealed request
 * (the arguments and the whole principal) and its worst-case records within
 * `recordBytes`. A call is therefore held, or refused `record_too_large` at
 * admission, which writes its `denied` record and nothing else; the journal
 * writer refuses no batch, and a held call runs once when approved. On the
 * journal store, with test/support/journal-gate.ts's rulebook: `issue_refund`
 * above 10,000 is held for `finance` (BOB).
 */
describe('the worst-case held call (draft §7, 20-07a)', () => {
  const pad = (ch: string, n: number): string => ch.repeat(n);
  const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');
  /** A refund held for approval: 20,000 is above the 10,000 threshold. */
  const ARGS = { invoice_id: 'inv-1', amount: 20_000 } as const;
  /** The canonical held request `{ tool, args }`, as `heldRequestBytes` measures it (plan_handle is stripped before). */
  const requestBytes = (note: string): number => Buffer.byteLength(canonicalise({ tool: 'issue_refund', args: { ...ARGS, note } }), 'utf8');
  /** A note making the held request exactly `bytes` long. */
  const noteFor = (bytes: number): string => {
    const note = pad('n', bytes - requestBytes(''));
    expect(requestBytes(note)).toBe(bytes);
    return note;
  };
  /** 128 scopes of 4,096 bytes as JSON: 2 brackets, 127 commas, 256 quotes and 3,711 characters. */
  const scopesAtLimit = (): string[] => {
    const scopes = Array.from({ length: 128 }, (_, i) => pad('s', i < 127 ? 29 : 3711 - 127 * 29));
    expect(scopes.length).toBe(PERSISTED_LIMITS.principalScopes);
    expect(jsonBytes(scopes)).toBe(PERSISTED_LIMITS.principalScopesBytes);
    return scopes;
  };
  /** Eight hops, each with a 256-byte subject and a 256-byte issuer. */
  const hopsAtLimit = () => Array.from({ length: PERSISTED_LIMITS.delegationHops }, (_, i) => ({ subject: `${i}${pad('d', 255)}`, issuer: `${i}${pad('i', 255)}` }));
  /** 64 claims, each a 256-byte name and a 256-byte string value. */
  const claimsAtLimit = (): Record<string, string> =>
    Object.fromEntries(Array.from({ length: PERSISTED_LIMITS.principalClaims }, (_, i) => [`${String(i).padStart(2, '0')}${pad('c', 254)}`, pad('v', 256)]));
  /**
   * ALICE with `extra`, through the identity check: the principal is within every limit of draft §7, as a token's,
   * a resolver's or a direct caller's must be. The subject stays ALICE's: the journal gate maps roles by subject.
   */
  const principal = (extra: Partial<Principal> = {}): Principal => {
    const admitted = admitPrincipal(Object.freeze({ ...ALICE, ...extra }));
    expect(admitted).toBeDefined();
    return admitted!;
  };
  /** A principal of exactly `bytes` of JSON, its size in userKey, then quotaKey, over 128 scopes and 8 hops at their limits. */
  const largeToken = (bytes: number): Principal => {
    const base = { scopes: scopesAtLimit(), delegation: hopsAtLimit() };
    const room = bytes - jsonBytes(principal(base));
    const toUser = Math.min(room, PERSISTED_LIMITS.principalKeyBytes - ALICE.userKey.length);
    const made = principal({ ...base, userKey: ALICE.userKey + pad('u', toUser), quotaKey: ALICE.quotaKey + pad('b', room - toUser) });
    expect(jsonBytes(made)).toBe(bytes);
    return made;
  };
  /** A principal of exactly `bytes` of JSON, its size in claims of up to 256-byte values. */
  const manyClaims = (bytes: number): Principal => {
    const claims: Record<string, string> = {};
    for (let i = 0; jsonBytes(principal({ claims })) < bytes; i += 1) {
      const name = `c${String(i).padStart(2, '0')}`;
      claims[name] = '';
      const short = bytes - jsonBytes(principal({ claims }));
      claims[name] = pad('v', Math.max(0, Math.min(256, short)));
    }
    const made = principal({ claims });
    expect(jsonBytes(made)).toBe(bytes);
    return made;
  };

  const gateKeys = (): GateKeys => ({ content: ring(key('c1')), principal: ring(key('p1')), request: ring(key('r1')) });

  /** Call `issue_refund` under a fresh plan: the hold's ID, or the rules of the call's own `denied` record. */
  async function attempt(g: JournalGate, who: Principal, note: string): Promise<{ held: string } | { refused: readonly string[] }> {
    // Each call is a few seconds after the last on the gate's clock, so the per-person rate never refuses it.
    g.advance(5_000);
    const handle = await g.planHandle(['issue_refund'], who);
    const reply = await g.call(who, 'issue_refund', { ...ARGS, note, plan_handle: handle });
    if (reply.isError !== true) {
      const body = json(reply);
      expect(body.status).toBe('held');
      return { held: body.hold_id as string };
    }
    const decisionId = /\(decision ([^)]+)\)$/.exec(textOf(reply))![1]!;
    const denied = (await g.store.get<CallerEvidenceRecord>(`evidence/${decisionId}/denied`, { fresh: true }))!.value;
    return { refused: denied.rulesFired };
  }

  /** What admission writes, counted: holds, sealed requests, hold.created events, held records, refusals (record_too_large, or the hold limits' hold.request_too_large). */
  async function written(g: JournalGate): Promise<Record<string, number>> {
    const count = async (prefix: string, keep: (value: Record<string, unknown>) => boolean = () => true): Promise<number> => {
      let n = 0;
      for await (const [, entry] of g.store.scan(prefix)) if (keep(entry.value as Record<string, unknown>)) n += 1;
      return n;
    };
    return {
      holds: await count('hold/'),
      requests: await count('hold-request/'),
      created: await count('outbox/', (event) => event.type === 'hold.created'),
      held: await count('evidence/', (record) => record.phase === 'held'),
      refused: await count(
        'evidence/',
        (record) => record.phase === 'denied' && ['record_too_large', 'hold.request_too_large'].some((rule) => (record.rulesFired as string[]).includes(rule)),
      ),
    };
  }

  /** The writer refused no batch. */
  const writerRefusedNothing = (g: JournalGate): void => {
    expect(g.store.journalMetrics().conflicts).toMatchObject({ recordTooLarge: 0, batchTooLarge: 0 });
  };

  /** Approve every hold with the largest attestation an approver may give; each runs once and completes. */
  async function approveAll(g: JournalGate, holdIds: readonly string[]): Promise<void> {
    const ran = g.calls.length;
    for (const holdId of holdIds) {
      expect(await g.decide(BOB, holdId, 'approve', { attestation: pad('A', PERSISTED_LIMITS.attestationBytes) })).toMatchObject({ ok: true });
    }
    await g.settled();
    expect(g.calls.length - ran).toBe(holdIds.length);
    for (const holdId of holdIds) {
      const record = await g.record(holdId);
      expect(record?.status).toBe('completed');
      expect(record?.executions).toHaveLength(1);
    }
  }

  it('across principals up to every identity limit, with small arguments or a held request of exactly 8 KiB: held, or (a principal over 2,048 bytes) refused hold.request_too_large at admission with nothing else written; the writer refuses no batch; each hold runs once when approved', async () => {
    const home = await journalHome();
    const keys = gateKeys();
    // The 'raw' profile: a run's authorized record carries the arguments (20-07b).
    const g = await startGate(home, { keys, evidenceProfile: 'raw' });
    const MATRIX: readonly (readonly [string, Principal])[] = [
      [
        'every identity limit at its maximum',
        principal({
          issuer: `https://${pad('i', PERSISTED_LIMITS.issuerBytes - 8)}`,
          clientId: pad('c', 256),
          tenant: `${pad('n', 32)}/${pad('t', 256)}`,
          delegation: hopsAtLimit(),
          scopes: scopesAtLimit(),
          quotaKey: pad('b', PERSISTED_LIMITS.principalKeyBytes),
          userKey: pad('u', PERSISTED_LIMITS.principalKeyBytes),
          tokenExpiresAt: 1_900_000_000,
          claims: claimsAtLimit(),
        }),
      ],
      [
        'every identity limit at its maximum, without claims',
        principal({
          issuer: `https://${pad('i', PERSISTED_LIMITS.issuerBytes - 8)}`,
          clientId: pad('c', 256),
          tenant: `${pad('n', 32)}/${pad('t', 256)}`,
          delegation: hopsAtLimit(),
          scopes: scopesAtLimit(),
          quotaKey: pad('b', PERSISTED_LIMITS.principalKeyBytes),
          userKey: pad('u', PERSISTED_LIMITS.principalKeyBytes),
        }),
      ],
      ['4,096 bytes of scopes', principal({ scopes: scopesAtLimit() })],
      ['4,096 bytes of scopes and 8 hops', principal({ scopes: scopesAtLimit(), delegation: hopsAtLimit() })],
      [
        '4,096 bytes of scopes, 8 hops and 2,048-byte keys',
        principal({ scopes: scopesAtLimit(), delegation: hopsAtLimit(), quotaKey: pad('b', 2048), userKey: pad('u', 2048) }),
      ],
      ['64 claims at their limits', principal({ claims: claimsAtLimit() })],
      ['an ordinary principal', principal()],
    ];
    const NOTES = [['small arguments', 'x'], ['a held request of 8 KiB', noteFor(PERSISTED_LIMITS.heldRequestBytes)]] as const;
    let open = true;
    try {
      const holdIds: string[] = [];
      let refused = 0;
      for (const [, who] of MATRIX) {
        for (const [, note] of NOTES) {
          const before = await written(g);
          const outcome = await attempt(g, who, note);
          const after = await written(g);
          if ('held' in outcome) {
            holdIds.push(outcome.held);
            expect(after).toEqual({ ...before, holds: before.holds + 1, requests: before.requests + 1, created: before.created + 1, held: before.held + 1 });
          } else {
            refused += 1;
            expect(outcome.refused).toEqual(['hold.request_too_large']);
            // Its denied record, and nothing of the hold: no hold, no sealed request, no event.
            expect(after).toEqual({ ...before, refused: before.refused + 1 });
          }
          writerRefusedNothing(g);
        }
      }
      // Both outcomes happen: the matrix runs through both paths.
      expect(holdIds.length).toBeGreaterThan(0);
      expect(refused).toBeGreaterThan(0);
      // Over the principal's cap is its own rule, so no call here is refused record_too_large (21A-07b).
      expect(g.gate.recordMetrics()).toMatchObject({ recordTooLargeAtHold: 0, recordTooLargeAtDecision: 0 });
      // Only the ordinary principal is within the 2,048 bytes: two holds, one per request size.
      expect(holdIds).toHaveLength(2);
      expect(refused).toBe((MATRIX.length - 1) * NOTES.length);

      await approveAll(g, holdIds);
      writerRefusedNothing(g);
      expect(g.gate.recordMetrics()).toMatchObject({ recordTooLargeAtDecision: 0 });

      // The journal reopens over what was written (a start reads and checks every record and both chains).
      const counts = await written(g);
      open = false;
      await g.close();
      const again = await startGate(home, { keys, evidenceProfile: 'raw' });
      try {
        expect(await written(again)).toEqual(counts);
      } finally {
        await again.close();
      }
    } finally {
      if (open) await g.close();
    }
  }, 60_000);

  // The practical limits (CHANGELOG, Known limits). A record format that grows or shrinks moves them: update both.

  it('(a) with an ordinary principal (297 bytes of JSON), a held request of exactly 8 KiB is held, and one byte more is refused hold.request_too_large at the request bound (21A-07b: the old limit of 7,302 bytes was the run\'s worst case, which the record\'s own fields replace)', async () => {
    const g = await startGate(await journalHome(), { keys: gateKeys(), evidenceProfile: 'raw' });
    try {
      const ordinary = principal();
      expect(jsonBytes(ordinary)).toBe(297);
      const held = await attempt(g, ordinary, noteFor(PERSISTED_LIMITS.heldRequestBytes));
      expect(held).toEqual({ held: expect.any(String) });
      expect(await attempt(g, ordinary, noteFor(PERSISTED_LIMITS.heldRequestBytes + 1))).toEqual({ refused: ['hold.request_too_large'] });
      writerRefusedNothing(g);
      await approveAll(g, [(held as { held: string }).held]);
      writerRefusedNothing(g);
    } finally {
      await g.close();
    }
  }, 60_000);

  /** A principal of exactly `bytes` of JSON, the bytes in a longer user key (a person of its own for each size). */
  const keyedPrincipal = (bytes: number): Principal => {
    const room = bytes - jsonBytes(principal());
    const made = principal({ userKey: ALICE.userKey + pad('u', room) });
    expect(jsonBytes(made)).toBe(bytes);
    return made;
  };

  it('(b) with tiny arguments or a request of exactly 8 KiB, a principal of 2,048 bytes of JSON is held and one of 2,049 is refused hold.request_too_large, whichever fields hold the bytes', async () => {
    const g = await startGate(await journalHome(), { keys: gateKeys(), evidenceProfile: 'raw' });
    try {
      const holdIds: string[] = [];
      for (const make of [keyedPrincipal, manyClaims]) {
        for (const note of ['x', noteFor(PERSISTED_LIMITS.heldRequestBytes)]) {
          const held = await attempt(g, make(PERSISTED_LIMITS.heldPrincipalBytes), note);
          expect(held).toEqual({ held: expect.any(String) });
          holdIds.push((held as { held: string }).held);
          expect(await attempt(g, make(PERSISTED_LIMITS.heldPrincipalBytes + 1), note)).toEqual({ refused: ['hold.request_too_large'] });
          writerRefusedNothing(g);
        }
      }
      await approveAll(g, holdIds);
      writerRefusedNothing(g);
    } finally {
      await g.close();
    }
  }, 60_000);

  // ─── The records' keys (20-07b, the CTO's question on 20-07a's margins) ─────────
  //
  // The writer measures a record as JSON.stringify([key, value]), so admission's worst-case estimates of the hold
  // record and the run's authorized record count their keys too. These tests use the longest keys there are: 32-character
  // key IDs (the hold key is 146 characters); decision and hold IDs have one length.

  /** Every ring under a 32-character key ID, the longest a key ID may be. */
  const longKeys = (): GateKeys => ({ content: ring(key(pad('c', 32))), principal: ring(key(pad('p', 32))), request: ring(key(pad('r', 32))) });
  /** A record's size as the journal writer measures it against recordBytes: the UTF-8 of [key, value]. */
  const writerBytes = (k: string, value: unknown): number => Buffer.byteLength(JSON.stringify([k, value]), 'utf8');
  /** An evidence record as the writer measured it: before the journal set its chain fields. */
  const asCommitted = (record: Record<string, unknown>): Record<string, unknown> => ({
    ...record, v: 0, seq: 0, prev: UNCHAINED, evidenceSeq: 0, evidencePrev: UNCHAINED, hash: UNCHAINED,
  });
  /** The largest the writer measured among the written records under `prefix` that `keep` picks. */
  async function largest(g: JournalGate, prefix: string, keep: (value: Record<string, unknown>) => boolean, shape = (v: Record<string, unknown>) => v): Promise<number> {
    let most = 0;
    for await (const [k, entry] of g.store.scan(prefix)) {
      const value = entry.value as Record<string, unknown>;
      if (keep(value)) most = Math.max(most, writerBytes(k, shape(value)));
    }
    return most;
  }
  /** The largest written authorized record of a run on approval, as the writer measured it. */
  const largestRunAuthorized = (g: JournalGate): Promise<number> =>
    largest(g, 'evidence/', (r) => r.phase === 'authorized' && r.holdId !== null, asCommitted);
  /**
   * The measured margins (20-07b summary), pinned like (a) and (b): how far the written records stay below recordBytes
   * when admission's estimate is at it. The authorized record of a run, at (a) and (b) with 32-character key IDs; the
   * hold record at its largest, past two escaped role names, at the alsoApprovedBy boundary.
   */
  const AUTHORIZED_SLACK = 2_344;
  const HOLD_SLACK_PAST_ESCAPES = 179;
  /** An alsoApprovedBy list whose JSON is exactly `bytes`: 64-character role names, the last one shorter. */
  const approvers = (bytes: number): string[] => {
    const name = (i: number, len: number): string => `a${String(i).padStart(4, '0')}${pad('r', len - 5)}`;
    const n = Math.max(0, Math.ceil((bytes - 4 - 64) / 67));
    let m = bytes - 4 - 67 * n;
    const lens = Array.from({ length: n }, () => 64);
    if (m < 5) {
      lens[n - 1]! -= 5 - m;
      m = 5;
    }
    const names = [...lens.map((len, i) => name(i, len)), name(n, m)];
    expect(jsonBytes(names)).toBe(bytes);
    return names;
  };
  /** The gate's rulebook, with `issue_refund` also approved by `names` (each a role of its own). */
  const withApprovers = (names: readonly string[]) => {
    const refund = JOURNAL_RULEBOOK.tools.issue_refund!;
    return {
      roles: Object.fromEntries(names.map((name) => [name, { tools: ['note'] }])),
      rulebook: { ...JOURNAL_RULEBOOK, tools: { ...JOURNAL_RULEBOOK.tools, issue_refund: { ...refund, hold: { ...refund.hold!, alsoApprovedBy: names } } } } as Rulebook,
    };
  };

  it('the hold record counts its key: with 32-character key IDs, an alsoApprovedBy of 9,330 bytes of JSON is held and one of 9,331 is refused at admission; the largest record the held one can become, with room for two roles that JSON escapes, is within recordBytes', async () => {
    const outcome = async (bytes: number) => {
      const g = await startGate(await journalHome(), { keys: longKeys(), ...withApprovers(approvers(bytes)) });
      return { g, outcome: await attempt(g, ALICE, 'x') };
    };
    const over = await outcome(9_331);
    try {
      expect(over.outcome).toEqual({ refused: expect.arrayContaining(['record_too_large']) });
      writerRefusedNothing(over.g);
    } finally {
      await over.g.close();
    }
    const { g, outcome: held } = await outcome(9_330);
    try {
      expect(held).toEqual({ held: expect.any(String) });
      await approveAll(g, [(held as { held: string }).held]);
      writerRefusedNothing(g);
      // The written hold, after its run: one execution and the decision.
      const holds: [string, CallHoldRecord][] = [];
      for await (const [k, entry] of g.store.scan('hold/')) holds.push([k, entry.value as CallHoldRecord]);
      expect(holds).toHaveLength(1);
      const [holdKey, record] = holds[0]!;
      expect(holdKey).toHaveLength(146);
      // What this hold can become at most: eight executions with the longest outcome, error class and marks (21B), every final
      // field, the longest status and refusal, its own times (real ones, not the estimate's 16-digit ones).
      const at = record.createdAt;
      const execution = { ...record.executions[0]!, outcome: 'settled_not_done' as const, errorClass: 'handler_timeout' as const, finishedAt: at, notSent: true as const, httpStatus: 599 };
      const largestReal = {
        ...record,
        status: 'uncertain',
        executions: Array.from({ length: PERSISTED_LIMITS.attempts }, (_, i) => ({ ...execution, attempt: i + 1 })),
        deadLetterUntil: at, refusal: 'request_unreadable', genericAnswer: true, finishedAt: at, resultUntil: at, tombstoneUntil: at,
      };
      // Two role names (the caller's, the approver's) of 64 bytes that JSON writes as \u00XX: 6 bytes each, not 1.
      const escapedRoles = 2 * 64 * 5;
      const room = PERSISTED_LIMITS.recordBytes - writerBytes(holdKey, largestReal);
      expect(room).toBeGreaterThanOrEqual(escapedRoles);
      // The margin, for the summary: the estimate (at the limit, as this is the boundary) over the largest real record.
      expect(room - escapedRoles).toBe(HOLD_SLACK_PAST_ESCAPES);
    } finally {
      await g.close();
    }
  }, 120_000);

  it('with 32-character key IDs, across the boundaries (a) and (b), byte by byte: each call is held or refused at admission, every hold runs when approved with a 4 KiB attestation, and the writer refuses nothing; the authorized records keep room for the upstream stamp', async () => {
    // Up to 33 + 33 pending holds: above the default admission caps of 32, and the largest the rulebook allows
    // is 50 (20-RV-12), so a person's plans and holds are spread over several people, as the same sizes.
    const admission = { ...DEFAULT_ADMISSION, openPlans: 50, pendingHolds: 50 };
    // The 'raw' profile: the run's authorized record carries the arguments, as the estimate assumes.
    const g = await startGate(await journalHome(), { keys: longKeys(), evidenceProfile: 'raw', rulebook: { ...JOURNAL_RULEBOOK, admission } as Rulebook });
    try {
      const holdIds: string[] = [];
      let refused = 0;
      const sweep = async (who: Principal, note: string): Promise<void> => {
        const outcome = await attempt(g, who, note);
        if ('held' in outcome) holdIds.push(outcome.held);
        else {
          expect(outcome.refused).toEqual(['hold.request_too_large']);
          refused += 1;
        }
        writerRefusedNothing(g);
      };
      // (a): an ordinary principal, held requests from 8,160 to 8,224 bytes (8,192 held, 8,193 refused).
      // A new person every 25 calls, of a user key of the same length, so the request is the same size.
      const person = (n: number): Principal => principal({ userKey: `${ALICE.userKey.slice(0, -2)}${String(n).padStart(2, '0')}` });
      const bound = PERSISTED_LIMITS.heldRequestBytes;
      for (let bytes = bound - 32; bytes <= bound + 32; bytes += 1) await sweep(person(Math.floor((bytes - (bound - 32)) / 25)), noteFor(bytes));
      expect(holdIds).toHaveLength(33);
      expect(refused).toBe(32);
      // (b): tiny arguments, principals from 2,016 to 2,080 bytes of JSON (2,048 held, 2,049 refused), each its own person.
      const cap = PERSISTED_LIMITS.heldPrincipalBytes;
      for (let bytes = cap - 32; bytes <= cap + 32; bytes += 1) await sweep(keyedPrincipal(bytes), 'x');
      expect(holdIds).toHaveLength(66);
      expect(refused).toBe(64);
      await approveAll(g, holdIds);
      writerRefusedNothing(g);
      expect(g.gate.recordMetrics()).toMatchObject({ recordTooLargeAtDecision: 0, recordTooLargeAtHold: 0 });
      // The runs' authorized records, as the writer measured them: the largest keeps room for the upstream stamp
      // proxy and wrap mode add (a 64-character upstream ID: 78 bytes), which admission counts through the store.
      const authorized = await largestRunAuthorized(g);
      expect(PERSISTED_LIMITS.recordBytes - authorized).toBeGreaterThanOrEqual(78);
      expect(PERSISTED_LIMITS.recordBytes - authorized).toBe(AUTHORIZED_SLACK);
    } finally {
      await g.close();
    }
  }, 180_000);

  // ─── Plan holds (20-RV-2, m2) ──────────────────────────────────────────────────
  //
  // A plan above its caps is held: its sealed request (the whole principal, the caller's role, the requester salt and
  // digest) and its hold record are written in the declaring batch. Admission measures both as the writer does, with
  // their keys, the hold record at the largest it can become, as for call holds: a plan hold is held or refused
  // record_too_large at admission, and the writer refuses nothing about it (draft §7).

  /** Above `issue_refund`'s plan cap of 20 calls: held for `finance`, the tool's approver role. */
  const ABOVE_CAPS = { goal: 'refund the batch', tools: ['issue_refund'], limits: { issue_refund: { max_calls: 21 } } };

  /** Declare a plan above its caps: the plan hold's ID, or the rules of the plan's denial record. */
  async function declareAbove(g: JournalGate, who: Principal): Promise<{ held: string } | { refused: readonly string[] }> {
    // A few seconds apart on the gate's clock, so the per-person rate never refuses one.
    g.advance(5_000);
    const reply = await g.call(who, 'declare_intent', ABOVE_CAPS);
    if (reply.isError !== true) {
      const body = json(reply);
      expect(body.status).toBe('held');
      return { held: body.hold_id as string };
    }
    const decisionId = /\(decision ([^)]+)\)$/.exec(textOf(reply))![1]!;
    const denied = (await g.store.get<CallerEvidenceRecord>(`evidence/${decisionId}/plan`, { fresh: true }))!.value;
    expect(denied.outcome).toBe('deny');
    return { refused: denied.rulesFired };
  }

  /** What declaring writes, counted: plans, plan holds, sealed requests, hold.created events, held plans, record_too_large refusals. */
  async function planWritten(g: JournalGate): Promise<Record<string, number>> {
    const count = async (prefix: string, keep: (value: Record<string, unknown>) => boolean = () => true): Promise<number> => {
      let n = 0;
      for await (const [, entry] of g.store.scan(prefix)) if (keep(entry.value as Record<string, unknown>)) n += 1;
      return n;
    };
    return {
      plans: await count('plan/'),
      holds: await count('hold/'),
      requests: await count('hold-request/'),
      created: await count('outbox/', (event) => event.type === 'hold.created'),
      held: await count('evidence/', (record) => record.phase === 'plan' && record.outcome === 'hold'),
      refused: await count('evidence/', (record) => record.phase === 'plan' && (record.rulesFired as string[]).includes('record_too_large')),
    };
  }

  /** Every plan hold approved by `finance` (BOB; `issue_refund`'s approver) with the largest attestation an approver may give: each plan is approved. */
  async function approvePlans(g: JournalGate, holdIds: readonly string[]): Promise<void> {
    for (const holdId of holdIds) {
      expect((await g.record(holdId))?.approverRole).toBe('finance');
      expect(await g.decide(BOB, holdId, 'approve', { attestation: pad('A', PERSISTED_LIMITS.attestationBytes) })).toMatchObject({ ok: true, status: 'approved' });
      expect((await g.record(holdId))?.status).toBe('approved');
    }
  }

  /** The journal gate's rulebook, with room for many plan holds by one person. */
  const roomyRulebook = (): Rulebook =>
    ({
      ...JOURNAL_RULEBOOK,
      admission: { ...DEFAULT_ADMISSION, openPlans: 50, pendingHolds: 50 },
      planCaps: { '*': { ...JOURNAL_RULEBOOK.planCaps['*']!, aboveCapPerDay: 1_000 } },
    }) as Rulebook;

  it('a plan hold whose sealed request would be over recordBytes (40 claims of 64-byte names and 256-byte values, within every identity limit) is refused record_too_large at admission: nothing of the plan or its hold is written, the writer refuses nothing, and the metrics count it', async () => {
    const g = await startGate(await journalHome(), { keys: gateKeys() });
    try {
      const claims: Record<string, string> = {};
      for (let i = 0; i < 40; i += 1) claims[`c${String(i).padStart(63, '0')}`] = pad('v', 256);
      const who = principal({ claims });
      const before = await planWritten(g);
      expect(await declareAbove(g, who)).toEqual({ refused: ['record_too_large'] });
      expect(await planWritten(g)).toEqual({ ...before, refused: before.refused + 1 });
      writerRefusedNothing(g);
      expect(g.gate.planMetrics().refusals).toMatchObject({ record_too_large: 1 });
      expect(g.gate.recordMetrics()).toMatchObject({ recordTooLargeAtHold: 1, recordTooLargeAtDecision: 0 });
      // An ordinary principal's plan above the same caps is held.
      expect(await declareAbove(g, principal())).toEqual({ held: expect.any(String) });
    } finally {
      await g.close();
    }
  }, 60_000);

  it('a principal of 11,952 bytes of JSON can declare a plan that is held, and is approved with a 4 KiB attestation; one of 11,953 is refused at admission; the writer refuses nothing', async () => {
    const g = await startGate(await journalHome(), { keys: gateKeys(), evidenceProfile: 'raw' });
    try {
      const held = await declareAbove(g, largeToken(11_952));
      expect(held).toEqual({ held: expect.any(String) });
      expect(await declareAbove(g, largeToken(11_953))).toEqual({ refused: ['record_too_large'] });
      writerRefusedNothing(g);
      await approvePlans(g, [(held as { held: string }).held]);
      writerRefusedNothing(g);
    } finally {
      await g.close();
    }
  }, 60_000);

  it('with 32-character key IDs, across the plan-hold boundary byte by byte: each plan is held, or refused record_too_large at admission with nothing else written; every hold is approved with a 4 KiB attestation; the writer refuses nothing', async () => {
    const g = await startGate(await journalHome(), { keys: longKeys(), evidenceProfile: 'raw', rulebook: roomyRulebook() });
    try {
      const holdIds: string[] = [];
      let refused = 0;
      // 11,907 bytes of principal is held and 11,908 refused (11,952 under 2-character key IDs): the longer key IDs
      // lengthen the sealed request's key and the sealed blob's key ID.
      for (let bytes = 11_880; bytes <= 11_935; bytes += 1) {
        const before = await planWritten(g);
        const outcome = await declareAbove(g, largeToken(bytes));
        const after = await planWritten(g);
        if ('held' in outcome) {
          holdIds.push(outcome.held);
          expect(after).toEqual({ ...before, plans: before.plans + 1, holds: before.holds + 1, requests: before.requests + 1, created: before.created + 1, held: before.held + 1 });
        } else {
          refused += 1;
          expect(outcome.refused).toEqual(['record_too_large']);
          expect(after).toEqual({ ...before, refused: before.refused + 1 });
        }
        writerRefusedNothing(g);
      }
      expect(holdIds).toHaveLength(11_907 - 11_880 + 1);
      expect(refused).toBe(11_935 - 11_907);
      expect(g.gate.recordMetrics()).toMatchObject({ recordTooLargeAtHold: refused });
      await approvePlans(g, holdIds);
      writerRefusedNothing(g);
    } finally {
      await g.close();
    }
  }, 180_000);

});

describe('a plan hold\'s record is measured at admission at its largest (20-RV-2, m2)', () => {
  it('a plan above its caps whose hold record wouldn\'t fit recordBytes (ten tools of 128-byte names, ten 128-byte targets each) is refused record_too_large at admission, and the store refuses nothing', async () => {
    const names = Array.from({ length: 10 }, (_, i) => `${i}${'t'.repeat(127)}`);
    const schemas: Record<string, StrictSchema> = Object.fromEntries(
      names.map((name) => [name, { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } as StrictSchema]),
    );
    const { backend, toolDefinitions } = createBuildBackend(
      names.map((name) => ({ name, inputSchema: schemas[name] as BuildToolDefinition['inputSchema'], handler: () => 'ran' })),
    );
    const roles = snapshotRoleConfig({ agent: { tools: names }, lead: { tools: '*' as const } }, names, { mode: 'enforce', allowAll: false });
    const rb = normaliseRulebook(
      {
        version: 1,
        tools: Object.fromEntries(names.map((name) => [name, { needsPlan: true, target: { arg: '/id', canonicalise: [], pattern: '^[0-9x]+$' } }])),
        planApproverRole: 'lead',
        planCaps: { '*': { tools: Object.fromEntries(names.map((name) => [name, { calls: 5 }])), maxExpiresInSeconds: 3600 } },
      } as unknown as Rulebook,
      { tools: toolDefinitions, roles, mode: 'enforce', keys: true, warn: () => undefined },
    );
    const engine = new MCPackEngine(toolDefinitions, { roles });
    engines.push(engine);
    const memory = createMemoryStateStore({ clock: createGateClock({ wall: () => Date.now() }) });
    const refusedByStore: string[] = [];
    const store: MemoryStateStore = {
      ...memory,
      commit: async (batch, o) => {
        const committed = await memory.commit(batch, o);
        if (!committed.ok) refusedByStore.push(committed.conflict);
        return committed;
      },
    };
    const gate = createGate({
      mode: 'enforce',
      engine, roles, roleOf: () => 'agent', backend, toolNames: new Set(names), serverInfo: { name: 'admission-test', version: '0' },
      schemas: new Map(Object.entries(schemas)), rulebook: rb, policyHash: policyHash(rb), store,
    });
    const targets = Object.fromEntries(names.map((name) => [name, Array.from({ length: PERSISTED_LIMITS.planTargets }, (_, j) => `${j}${'x'.repeat(127)}`)]));
    const reply = await gate.callTool(
      testPrincipal(),
      'declare_intent',
      { goal: 'g', tools: names, targets, limits: { [names[0]!]: { max_calls: 6 } } },
      new AbortController().signal,
    );
    expect(textOf(reply)).toMatch(/^Plan denied\. \(decision dec_/);
    expect(await evidenceRules(memory)).toEqual(['record_too_large']);
    expect(refusedByStore).toEqual([]);
    expect(await count(memory, 'hold/')).toBe(0);
    expect(await count(memory, 'plan/')).toBe(0);
  });
});

// ─── A plan's own record (20-RV-5, item 7) ──────────────────────────────────────

describe('a plan\'s own record is measured at admission at its largest (20-RV-5)', () => {
  /** Ten tools of 128-byte names, each a plan tool with a target; caps of 5 calls, so a plan naming them is approved. */
  const NAMES_128 = Array.from({ length: 10 }, (_, i) => `${i}${'t'.repeat(127)}`);
  /** `n` targets of 128 bytes for each tool. */
  const targetsOf = (n: number): Record<string, string[]> =>
    Object.fromEntries(NAMES_128.map((name) => [name, Array.from({ length: n }, (_, j) => `${j}${'x'.repeat(127)}`)]));

  /** A gate over a memory store that keeps every conflict it answers (the writer measures records the same way). */
  function bigPlans(evidenceProfile?: 'minimal' | 'facts' | 'raw', writerRefuses?: (put: Record<string, unknown>) => boolean) {
    const schemas: Record<string, StrictSchema> = Object.fromEntries(
      NAMES_128.map((name) => [name, { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } as StrictSchema]),
    );
    const { backend, toolDefinitions } = createBuildBackend(
      NAMES_128.map((name) => ({ name, inputSchema: schemas[name] as BuildToolDefinition['inputSchema'], handler: () => 'ran' })),
    );
    const roles = snapshotRoleConfig({ agent: { tools: NAMES_128 }, lead: { tools: '*' as const } }, NAMES_128, { mode: 'enforce', allowAll: false });
    const rb = normaliseRulebook(
      {
        version: 1,
        tools: Object.fromEntries(NAMES_128.map((name) => [name, { needsPlan: true, target: { arg: '/id', canonicalise: ['trim'], pattern: '^[0-9x]+$' } }])),
        planApproverRole: 'lead',
        planCaps: { '*': { tools: Object.fromEntries(NAMES_128.map((name) => [name, { calls: 5 }])), maxExpiresInSeconds: 3600 } },
      } as unknown as Rulebook,
      { tools: toolDefinitions, roles, mode: 'enforce', keys: true, warn: () => undefined },
    );
    const engine = new MCPackEngine(toolDefinitions, { roles });
    engines.push(engine);
    const memory = createMemoryStateStore({ clock: createGateClock({ wall: () => Date.now() }) });
    const refusedByStore: string[] = [];
    const store: MemoryStateStore = {
      ...memory,
      commit: async (batch, o) => {
        // A stand-in for the writer's own refusal (the measure of the real one is the memory store's, the same).
        if (writerRefuses?.(batch.put) === true) return { ok: false, conflict: 'record_too_large' };
        const committed = await memory.commit(batch, o);
        if (!committed.ok) refusedByStore.push(committed.conflict);
        return committed;
      },
    };
    const gate = createGate({
      mode: 'enforce',
      engine, roles, roleOf: () => 'agent', backend, toolNames: new Set(NAMES_128), serverInfo: { name: 'admission-test', version: '0' },
      schemas: new Map(Object.entries(schemas)), rulebook: rb, policyHash: policyHash(rb), store, evidenceProfile,
    });
    let people = 0;
    let last: Principal = testPrincipal();
    return {
      gate,
      memory,
      refusedByStore,
      /** Declare a plan of every tool, by a new person each time (no per-person limit is reached). */
      declare: (args: Record<string, unknown>): Promise<CallToolResult> => {
        last = testPrincipal({ subject: `person-${(people += 1)}` });
        return gate.callTool(last, 'declare_intent', { tools: NAMES_128, ...args }, new AbortController().signal);
      },
      /** The person who declared last. */
      last: (): Principal => last,
      /** A call of `tool` by `who`. */
      call: (who: Principal, tool: string, args: Record<string, unknown>): Promise<CallToolResult> => gate.callTool(who, tool, args, new AbortController().signal),
    };
  }

  /** Every plan evidence record (phase `plan`), in no particular order. */
  async function planRecords(memory: MemoryStateStore): Promise<CallerEvidenceRecord[]> {
    const out: CallerEvidenceRecord[] = [];
    for await (const [, entry] of memory.scan('evidence/')) if ((entry.value as CallerEvidenceRecord).phase === 'plan') out.push(entry.value as CallerEvidenceRecord);
    return out;
  }

  /** `n` targets of 128 bytes as sent, which the rulebook's `trim` shortens to 8: the plan keeps the short ones, a raw record the long. */
  const paddedTargets = (counts: (i: number) => number): Record<string, string[]> =>
    Object.fromEntries(NAMES_128.map((name, i) => [name, Array.from({ length: counts(i) }, (_, j) => `${' '.repeat(120)}${j}xxxxxxx`)]));

  it('the review\'s scenario: ten tools of 128-byte names, each with ten 128-byte targets, and a 500-character goal, within every request limit: refused record_too_large at admission, nothing written, the store refuses nothing', async () => {
    const f = bigPlans();
    const reply = await f.declare({ goal: 'g'.repeat(PERSISTED_LIMITS.goalChars), targets: targetsOf(PERSISTED_LIMITS.planTargets) });
    expect(textOf(reply)).toMatch(/^Plan denied\. \(decision dec_/);
    expect(await evidenceRules(f.memory)).toEqual(['record_too_large']);
    expect(f.refusedByStore).toEqual([]);
    expect(await count(f.memory, 'plan/')).toBe(0);
    expect(f.gate.planMetrics().refusals).toEqual({ record_too_large: 1 });
    // The plan's own record: a decision-time refusal, not a hold's.
    expect(f.gate.recordMetrics()).toMatchObject({ recordTooLargeAtHold: 0, recordTooLargeAtDecision: 1 });
  });

  it('the boundary, byte by byte: with five 128-byte targets and one of 109 a tool, a goal of up to 149 characters is approved and one of 150 or more refused record_too_large at admission, with nothing written; the store refuses nothing; the largest plan, at its largest, is exactly a record the store takes', async () => {
    const f = bigPlans();
    let refused = 0;
    let handle = '';
    let owner = testPrincipal();
    const targets = Object.fromEntries(Object.entries(targetsOf(6)).map(([name, list]) => [name, list.map((t, j) => (j === 5 ? t.slice(0, 109) : t))]));
    for (let goal = 129; goal <= 169; goal += 1) {
      const plans = await count(f.memory, 'plan/');
      const reply = await f.declare({ goal: 'g'.repeat(goal), targets });
      if (goal <= 149) {
        expect(statusOf(reply)).toBe('approved');
        expect(await count(f.memory, 'plan/')).toBe(plans + 1);
        handle = (JSON.parse(textOf(reply)) as { plan_handle: string }).plan_handle;
        owner = f.last();
      } else {
        refused += 1;
        expect(textOf(reply)).toMatch(/^Plan denied\. \(decision dec_/);
        expect(await count(f.memory, 'plan/')).toBe(plans);
      }
      expect(f.refusedByStore).toEqual([]);
    }
    expect(refused).toBe(169 - 149);
    expect(f.gate.recordMetrics()).toMatchObject({ recordTooLargeAtHold: 0, recordTooLargeAtDecision: refused });
    // The 149-character plan is used: a call of every tool charges it, and the store takes each change.
    for (const [i, name] of NAMES_128.entries()) {
      expect(textOf(await f.call(owner, name, { id: targets[name]![i % 6]!, plan_handle: handle }))).toBe('ran');
    }
    expect(f.refusedByStore).toEqual([]);
    // At its largest (every tool's usage at 16 digits, the longest upstream binding, 21B), it is exactly recordBytes, and the store takes it.
    let largest: { key: string; version: number; value: Record<string, unknown> } | undefined;
    for await (const [key, entry] of f.memory.scan('plan/')) {
      if (largest === undefined || JSON.stringify(entry.value).length > JSON.stringify(largest.value).length) {
        largest = { key, version: entry.version, value: entry.value as Record<string, unknown> };
      }
    }
    const widest = {
      ...largest!.value,
      used: Object.fromEntries(NAMES_128.map((name) => [name, { calls: Number.MAX_SAFE_INTEGER, measure: Number.MAX_SAFE_INTEGER }])),
      binding: `hmac-sha512:${'k'.repeat(32)}:${'0'.repeat(128)}`,
    };
    expect(Buffer.byteLength(JSON.stringify([largest!.key, widest]), 'utf8')).toBe(PERSISTED_LIMITS.recordBytes);
    expect(await f.memory.commit({ expect: { [largest!.key]: largest!.version }, put: { [largest!.key]: widest } })).toEqual({ ok: true });
  });

  it('the raw profile: a request whose record would be over recordBytes as sent (targets the rulebook\'s trim shortens, so the plan record fits) is refused record_too_large at admission; its denial record is written without the arguments; the store refuses nothing', async () => {
    const f = bigPlans('raw');
    const reply = await f.declare({ goal: 'g'.repeat(PERSISTED_LIMITS.goalChars), targets: paddedTargets(() => PERSISTED_LIMITS.planTargets) });
    expect(textOf(reply)).toMatch(/^Plan denied\. \(decision dec_/);
    expect(f.refusedByStore).toEqual([]);
    expect(await count(f.memory, 'plan/')).toBe(0);
    const [denied, ...others] = await planRecords(f.memory);
    expect(others).toEqual([]);
    expect(denied).toMatchObject({ outcome: 'deny', rulesFired: ['record_too_large'], cut: ['args'] });
    expect(Object.hasOwn(denied!, 'args')).toBe(false);
    expect(f.gate.recordMetrics()).toMatchObject({ recordTooLargeAtHold: 0, recordTooLargeAtDecision: 1 });
  });

  it('the raw profile\'s boundary, byte by byte: four tools with ten padded targets and six with nine, a goal of up to 365 characters is approved with its arguments in its record, and 366 or more refused record_too_large, with its denial record; the store refuses nothing', async () => {
    const f = bigPlans('raw');
    const targets = paddedTargets((i) => (i < 4 ? 10 : 9));
    for (let goal = 345; goal <= 385; goal += 1) {
      const reply = await f.declare({ goal: 'g'.repeat(goal), targets });
      const decisionId = /"?(dec_[A-Za-z0-9_-]+)/.exec(textOf(reply))?.[1];
      const records = await planRecords(f.memory);
      const record = records.find((r) => (goal <= 365 ? r.outcome === 'allow' && (r.args as { goal?: string } | undefined)?.goal?.length === goal : r.decisionId === decisionId));
      if (goal <= 365) {
        expect(statusOf(reply)).toBe('approved');
        expect(Object.hasOwn(record!, 'args')).toBe(true);
        // An approved plan's record is never cut.
        expect(Object.hasOwn(record!, 'cut')).toBe(false);
      } else {
        expect(textOf(reply)).toMatch(/^Plan denied\. \(decision dec_/);
        // With its arguments while they fit (it is a few bytes shorter than the plan's own record), else without.
        expect(record).toMatchObject({ outcome: 'deny', rulesFired: ['record_too_large'] });
        // Whatever it lost, it says: its arguments are cut exactly when they are not there.
        expect(Object.hasOwn(record!, 'cut')).toBe(!Object.hasOwn(record!, 'args'));
        if (Object.hasOwn(record!, 'cut')) expect(record!.cut).toEqual(['args']);
      }
      expect(f.refusedByStore).toEqual([]);
    }
    expect(await count(f.memory, 'plan/')).toBe(365 - 345 + 1);
  });

  // ─── 20-RV-12 #4b: the burst record is measured only where it is written ────────

  it('20-RV-12 #4b: the raw profile\'s boundary is the plan\'s own record: the largest approved plan\'s record is exactly recordBytes (no unused burst applies, so none is measured); the store refuses nothing', async () => {
    const f = bigPlans('raw');
    const targets = paddedTargets((i) => (i < 4 ? 10 : 9));
    let largest = 0;
    let firstRefused = Infinity;
    for (let goal = 325; goal <= 400; goal += 1) {
      const reply = await f.declare({ goal: 'g'.repeat(goal), targets });
      if (reply.isError !== true) {
        const approved = (await planRecords(f.memory)).filter((r) => r.outcome === 'allow' && (r.args as { goal?: string } | undefined)?.goal?.length === goal);
        expect(approved).toHaveLength(1);
        largest = Math.max(largest, recordBytesOf(evidenceKey(approved[0]!), approved[0]!));
        expect(firstRefused).toBe(Infinity);
      } else {
        firstRefused = Math.min(firstRefused, goal);
      }
      expect(f.refusedByStore).toEqual([]);
    }
    // One more character is one more byte, so the first refused goal is the first that doesn't fit.
    expect(largest).toBe(PERSISTED_LIMITS.recordBytes);
    expect(firstRefused).toBe(366);
  });

  it('20-RV-12 #4b: when an unused burst does apply, its record drops the arguments rather than refusing a plan whose own record fits; the store refuses nothing', async () => {
    const f = bigPlans('raw');
    const targets = paddedTargets((i) => (i < 4 ? 10 : 9));
    const person = testPrincipal({ subject: 'burster' });
    const signal = new AbortController().signal;
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = Date.now();
    // Ten auto-approved plans of one person expire unused (the default burst is 10 in an hour).
    for (let i = 0; i < 10; i += 1) {
      vi.setSystemTime(t0 + i * 2_000);
      expect(statusOf(await f.gate.callTool(person, 'declare_intent', { tools: NAMES_128, goal: 'g', expires_in_seconds: 1 }, signal))).toBe('approved');
    }
    vi.setSystemTime(t0 + 10 * 60_000);
    // The largest plan whose own record fits (goal 365, as above; its burst record with the arguments would not): approved, and the burst is recorded.
    const reply = await f.gate.callTool(person, 'declare_intent', { tools: NAMES_128, goal: 'g'.repeat(365), targets }, signal);
    expect(statusOf(reply)).toBe('approved');
    const burst = (await planRecords(f.memory)).filter((r) => r.rulesFired.includes('plan.unused_burst'));
    expect(burst).toHaveLength(1);
    expect(recordBytesOf(evidenceKey(burst[0]!), burst[0]!)).toBeLessThanOrEqual(PERSISTED_LIMITS.recordBytes);
    expect(Object.hasOwn(burst[0]!, 'args')).toBe(false);
    expect(burst[0]!.cut).toEqual(['args']);
    expect(f.refusedByStore).toEqual([]);
  });

  // ─── 20-RV-12 #4a: the person's admission record ───────────────────────────────

  it('20-RV-12 #4a: the writer\'s record_too_large for a plan\'s batch is the refusal record_too_large, not plan.store_refused', async () => {
    const f = bigPlans(undefined, (put) => Object.keys(put).some((k) => k.startsWith('plan/')));
    const reply = await f.declare({ goal: 'g' });
    expect(textOf(reply)).toMatch(/^Plan denied\. \(decision dec_/);
    expect(await evidenceRules(f.memory)).toEqual(['record_too_large']);
    expect(f.gate.planMetrics().refusals).toEqual({ record_too_large: 1 });
  });

  it('20-RV-12 #4a: a person\'s admission record that would pass recordBytes is measured at admission: refused record_too_large, nothing written, the store refuses nothing', async () => {
    const f = bigPlans();
    expect(statusOf(await f.declare({ goal: 'g' }))).toBe('approved');
    const person = f.last();
    let userKey = '';
    let user: { version: number; value: Record<string, unknown> } | undefined;
    for await (const [key, entry] of f.memory.scan('')) {
      if (key.startsWith('admission/') && key.includes('user')) (userKey = key), (user = entry as never);
    }
    expect(userKey).not.toBe('');
    // Above-cap instants up to 100 bytes under the limit: the record is taken as it is, and one more open plan (over
    // 200 bytes) passes it. The lists the limits don't bound (above-cap, unused) are what the measure at admission is for.
    const at = Date.now();
    const withAboveCap = (n: number): Record<string, unknown> => ({ ...user!.value, aboveCap: Array.from({ length: n }, (_, i) => at - i) });
    let n = 0;
    while (recordBytesOf(userKey, withAboveCap(n + 1)) <= PERSISTED_LIMITS.recordBytes - 100) n += 1;
    const bloated = withAboveCap(n);
    expect(await f.memory.commit({ expect: { [userKey]: user!.version }, put: { [userKey]: bloated } })).toEqual({ ok: true });
    const plans = await count(f.memory, 'plan/');
    const reply = await f.gate.callTool(person, 'declare_intent', { tools: NAMES_128, goal: 'g' }, new AbortController().signal);
    expect(textOf(reply)).toMatch(/^Plan denied\. \(decision dec_/);
    expect(await count(f.memory, 'plan/')).toBe(plans);
    expect(f.refusedByStore).toEqual([]);
    expect(f.gate.planMetrics().refusals).toEqual({ record_too_large: 1 });
  });
});

describe('21A-18: carried admission records: prefixes, pruning, the merged balance', () => {
  const limits = { ...DEFAULT_ADMISSION, burst: 3, perMinute: 1 };
  const burst = { count: 10, windowMs: 3_600_000 };
  const NOW = 1_000_000_000;
  const rec = (over: Partial<UserAdmission> = {}): UserAdmission => ({ ...EMPTY_USER, ...over });

  it('a record key takes the enforce or the watch prefix, and the carried lookup follows the prefix it is given', async () => {
    const k1 = key('c1');
    const c1 = ring(k1);
    const c2 = ring(key('c2'), [k1]);
    expect(USER_ADMISSION_PREFIX).toBe('admission/user/');
    expect(WATCH_USER_ADMISSION_PREFIX).toBe('admission/watch/user/');
    const person = personDigest(c1, 'person-a');
    expect(admissionKeyOfPerson(person)).toBe(`admission/user/${person}`);
    expect(admissionKeyOfPerson(person, WATCH_USER_ADMISSION_PREFIX)).toBe(`admission/watch/user/${person}`);
    expect(userAdmissionKeyOf(c1, 'person-a')).toBe(`admission/user/${person}`);
    expect(userAdmissionKeyOf(c1, 'person-a', WATCH_USER_ADMISSION_PREFIX)).toBe(`admission/watch/user/${person}`);
    // A watch record under the retired key, named on the carried list, is found under the watch prefix only.
    const store = createMemoryStateStore();
    const watchKey = userAdmissionKeyOf(c1, 'person-a', WATCH_USER_ADMISSION_PREFIX);
    const listed = rec({ holds: [NOW + 1] });
    const items = { [watchKey]: { alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' } };
    expect(await store.commit({ put: { [watchKey]: listed, 'mcpack/carried': { v: 0, items } } })).toEqual({ ok: true });
    expect(await carriedAdmission(store, c2, 'person-a', WATCH_USER_ADMISSION_PREFIX)).toEqual([listed]);
    expect(await carriedAdmission(store, c2, 'person-a')).toEqual([]);
    // No retired key, nothing carried.
    expect(await carriedAdmission(store, c1, 'person-a', WATCH_USER_ADMISSION_PREFIX)).toEqual([]);
  });

  it('21A-19: a watch plan weighs 1 and holds nothing, and counts as an unused auto-approved one only when enforce would have approved it (admit\'s auto)', () => {
    const wide = { ...limits, aboveCapPerDay: 3 };
    const deployment = { record: { buckets: {} }, count: 0 };
    const approved = admit(EMPTY_USER, deployment, wide, { key: 'plan/a', expiresAt: NOW + 60_000, held: false, aboveCap: false, now: NOW });
    const wouldHold = admit(EMPTY_USER, deployment, wide, { key: 'plan/b', expiresAt: NOW + 60_000, held: false, aboveCap: false, now: NOW, auto: false });
    expect(approved.ok && approved.user.open[0]!.auto).toBe(true);
    expect(wouldHold.ok && wouldHold.user.open[0]!.auto).toBe(false);
    for (const r of [approved, wouldHold]) {
      expect(r.ok && r.user.holds).toEqual([]);
      expect(r.ok && r.user.aboveCap).toEqual([]);
      expect(r.ok && Object.values(r.deployment.buckets)).toEqual([1]);
    }
    expect(WATCH_DEPLOYMENT_ADMISSION_KEY).toBe('admission/watch/deployment');
  });

  it('carried records are pruned at now, every plan taken as used: an expired plan neither counts nor becomes an unused-burst instant', () => {
    const old = rec({
      open: [
        { key: 'plan/a', expiresAt: NOW - 10, auto: true },
        { key: 'plan/b', expiresAt: NOW + 10, auto: true },
      ],
      holds: [NOW - 1, NOW + 5],
      aboveCap: [NOW - 25 * 3_600_000, NOW - 5],
      rate: { tokens: 1, at: NOW - 60_000 },
    });
    const [pruned] = pruneCarried([old], NOW, burst);
    expect(pruned!.open.map((o) => o.key)).toEqual(['plan/b']);
    expect(pruned!.holds).toEqual([NOW + 5]);
    expect(pruned!.aboveCap).toEqual([NOW - 5]);
    expect(pruned!.unused).toEqual([]);
    expect(pruned!.rate).toEqual(old.rate);
  });

  it('the merged bucket is the fewest tokens of any record at now, written after the token with the active record\'s own lists', () => {
    const own = rec({ open: [{ key: 'plan/own', expiresAt: NOW + 1, auto: false }], rate: { tokens: 3, at: NOW } });
    const older = rec({ open: [{ key: 'plan/old', expiresAt: NOW + 1, auto: false }], rate: { tokens: 1, at: NOW } });
    const merged = mergeAdmission(own, [older], limits, NOW);
    expect(merged.open.map((o) => o.key)).toEqual(['plan/own', 'plan/old']);
    const written = withMergedBalance(own, { ...merged, rate: { tokens: 0, at: NOW } });
    expect(written.open.map((o) => o.key)).toEqual(['plan/own']);
    expect(written.rate).toEqual({ tokens: 0, at: NOW });
    expect(own.rate).toEqual({ tokens: 3, at: NOW });
  });
});
