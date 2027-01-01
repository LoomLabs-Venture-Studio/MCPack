/**
 * Watch mode's quotas (21A-17b; contracts draft 2.5, 2.1's `rolling_cap` row, A-23's watch part): nothing is charged or
 * reserved, every cumulative check is judged as if the stored usage were zero, and `cumulativeSkipped` names the
 * checks that were not evaluated against stored usage.
 *
 * The pipeline is built for real (plan store, quotas, memory store). An enforce pipeline over the same store charges
 * real usage first, so a watch call that passes where enforce would trip shows the stored usage is not read.
 */
import { describe, expect, it } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { StrictSchema } from '../src/canonical.js';
import type { CallContext, Decision, RiskEngine } from '../src/engine/risk-engine.js';
import type { GateMode, Principal } from '../src/contracts.js';
import { newDecisionId } from '../src/pipeline/refusals.js';
import { createQuotas } from '../src/pipeline/reserve.js';
import { createPipeline } from '../src/pipeline/stages.js';
import type { PipelineOutcome } from '../src/pipeline/stages.js';
import { createPlanStore } from '../src/plans/plan-store.js';
import { isToolAllowed, snapshotRoleConfig } from '../src/roles.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import { createGateClock, createMemoryStateStore } from '../src/state/memory-store.js';
import type { MemoryStateStore } from '../src/state/memory-store.js';
import type { CallerEvidenceRecord, CommitBatch, StateStore } from '../src/state/store.js';
import type { ToolDefinition } from '../src/types.js';
import { testRing, textOf } from './support/counting-upstream.js';

const PRINCIPAL: Principal = Object.freeze({
  kind: 'static', issuer: 'static', subject: 's', tenant: 't', delegation: [], scopes: [], quotaKey: 'b', userKey: 'u',
}) as Principal;

const num = { type: 'integer' };
const SCHEMAS: Record<string, StrictSchema> = {
  window: { type: 'object', properties: { n: num }, required: ['n'] },
  always: { type: 'object', properties: { n: num }, required: ['n'] },
  capped: { type: 'object', properties: { n: num }, required: ['n'] },
  planned: { type: 'object', properties: { n: num }, required: ['n'] },
  both: { type: 'object', properties: { n: num }, required: ['n'] },
  targeted: { type: 'object', properties: { id: { type: 'string' }, n: num }, required: ['id', 'n'] },
  plain: { type: 'object', properties: { q: { type: 'string' } } },
};
const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    // The approval threshold, with a window.
    window: { needsPlan: false, effect: 'e', measure: { arg: '/n', unit: 'u' }, hold: { approvalThreshold: 100, windowSeconds: 3600, approverRole: 'lead' } },
    // Always held: no window to skip.
    always: { needsPlan: false, effect: 'e', measure: { arg: '/n', unit: 'u' }, hold: { approvalThreshold: 0, approverRole: 'lead' } },
    // A rolling cap of 10 units, in calls too.
    capped: { needsPlan: false, measure: { arg: '/n', unit: 'u' } },
    // A plan with limits from the caps: 2 calls, 50 units.
    planned: { needsPlan: true, measure: { arg: '/n', unit: 'u' } },
    // All three cumulative checks.
    both: { needsPlan: true, effect: 'e', measure: { arg: '/n', unit: 'u' }, hold: { approvalThreshold: 100, windowSeconds: 3600, approverRole: 'lead' } },
    targeted: {
      needsPlan: false, effect: 'e', measure: { arg: '/n', unit: 'u' }, target: { arg: '/id', canonicalise: ['trim', 'casefold'], pattern: '^[a-z0-9]+$' },
      hold: { approvalThreshold: 100, windowSeconds: 3600, approverRole: 'lead' },
    },
    plain: { needsPlan: false },
  },
  planApproverRole: 'lead',
  planCaps: { '*': { tools: { planned: { calls: 2, measure: 50 }, both: { calls: 2, measure: 50 } }, maxExpiresInSeconds: 3600 } },
  rollingCaps: [
    { id: 'cap10', tools: ['capped'], windowSeconds: 60, measure: 10 },
    { id: 'cap10b', tools: ['both'], windowSeconds: 60, measure: 10 },
    { id: 'cap3', tools: ['plain'], windowSeconds: 60, calls: 3 },
  ],
};

/** An engine that records the context it was given and allows. */
function recording(): RiskEngine & { readonly seen: CallContext[] } {
  const seen: CallContext[] = [];
  return {
    name: 'rec', version: '1', seen,
    evaluateCall(ctx: CallContext): Decision {
      seen.push(ctx);
      return { outcome: 'allow', decisionId: ctx.decisionId, policyHash: ctx.policyHash, engine: { name: 'rec', version: '1' }, scores: {}, rulesFired: [] };
    },
  };
}

interface Spied extends StateStore {
  /** Every key a get or scan asked for, and every key a commit wrote. */
  readonly reads: string[];
  readonly writes: string[];
}

function spied(inner: MemoryStateStore): Spied {
  const reads: string[] = [];
  const writes: string[] = [];
  return {
    durability: inner.durability, sharing: inner.sharing, clock: inner.clock, reads, writes,
    open: () => inner.open(),
    getMany: (keys, opts) => (reads.push(...keys), inner.getMany(keys, opts)),
    get: (key, opts) => (reads.push(key), inner.get(key, opts)),
    scan: (prefix, opts) => (reads.push(`${prefix}*`), inner.scan(prefix, opts)),
    commit: (batch: CommitBatch, opts) => (writes.push(...Object.keys(batch.put ?? {})), inner.commit(batch, opts)),
    close: () => inner.close(),
  } as Spied;
}

function fixture(engine?: RiskEngine) {
  let time = Date.UTC(2026, 11, 16, 9);
  const clock = createGateClock({ wall: () => time });
  const memory = createMemoryStateStore({ clock });
  const store = spied(memory);
  const ring = testRing();
  const names = Object.keys(SCHEMAS);
  const tools: ToolDefinition[] = names.map((name) => ({ name, description: name, inputSchema: SCHEMAS[name] as ToolDefinition['inputSchema'] }));
  const roles = snapshotRoleConfig({ agent: { tools: names }, lead: { tools: '*' } }, names, { mode: 'enforce', allowAll: false });
  const rulebook = normaliseRulebook(RULEBOOK, { tools, roles, mode: 'enforce', keys: true, warn: () => undefined });
  const policy = policyHash(rulebook);
  const isVisible = (tool: string, role: string | undefined): boolean => isToolAllowed(tool, role, roles);
  const plans = createPlanStore({ mode: 'enforce', store, contentKey: () => ring, rulebook, policyHash: policy, isVisible, toolNames: new Set(names), now: () => clock.now() });
  const quotas = createQuotas({ store, contentKey: () => ring, rulebook, policyHash: policy, now: () => clock.now() });
  const dispatched: string[] = [];
  const pipelineOf = (mode: GateMode) =>
    createPipeline({
      mode, schemas: new Map(Object.entries(SCHEMAS)), isVisible, rulebook, policyHash: policy, plans, riskEngine: engine, now: () => clock.now(),
      hooks: { ...quotas.hooks, admitHold: () => ({ content: [{ type: 'text', text: 'held' }] }) },
      dispatch: async (call): Promise<CallToolResult> => (dispatched.push(call.tool), { content: [{ type: 'text', text: `ran ${call.tool}` }] }),
    });
  const enforce = pipelineOf('enforce');
  const watch = pipelineOf('watch');
  const signal = new AbortController().signal;
  let n = 0;
  // Sequential IDs, so the store's key order is the order of the decisions.
  const input = (tool: string, args: unknown) => ({ decisionId: `dec_${String(n++).padStart(22, '0')}`, principal: PRINCIPAL, role: 'agent', tool, args, now: clock.now(), signal });
  return {
    store, memory, dispatched, advance: (ms: number) => void (time += ms),
    enforce: (tool: string, args: unknown): Promise<PipelineOutcome> => enforce(input(tool, args)),
    watch: (tool: string, args: unknown): Promise<PipelineOutcome> => watch(input(tool, args)),
    async declare(tool: string): Promise<string> {
      const answer = JSON.parse(textOf(await plans.declare({ decisionId: newDecisionId(), principal: PRINCIPAL, role: 'agent', args: { goal: 'g', tools: [tool] } }))) as { plan_handle: string };
      return answer.plan_handle;
    },
    async authorized(): Promise<CallerEvidenceRecord[]> {
      const out: CallerEvidenceRecord[] = [];
      for await (const [, entry] of memory.scan('evidence/')) {
        const v = entry.value as CallerEvidenceRecord;
        if (v.phase === 'authorized') out.push(v);
      }
      return out;
    },
    async state(): Promise<string> {
      const entries: [string, unknown][] = [];
      for (const prefix of ['usage/', 'rolling/', 'op/', 'plan/']) for await (const [key, entry] of memory.scan(prefix, { fresh: true })) entries.push([key, entry.value]);
      return JSON.stringify(entries.sort((a, b) => a[0].localeCompare(b[0])));
    },
  };
}

/** The `authorized` record written for the call `at` (in decision order). */
const lastAuthorized = async (f: ReturnType<typeof fixture>): Promise<CallerEvidenceRecord> => (await f.authorized()).at(-1)!;

describe('WT-quotas: §2.5 row by row', () => {
  it('approvalThreshold 0 (always hold): wouldBe hold, nothing to skip', async () => {
    const f = fixture();
    await f.watch('always', { n: 1 });
    const record = await lastAuthorized(f);
    expect(record).toMatchObject({ wouldBe: { outcome: 'hold', stage: 'rules' }, rulesFired: ['hold.threshold'] });
    expect(record.cumulativeSkipped).toBeUndefined();
    expect(f.dispatched).toEqual(['always']);
  });

  it('approvalThreshold above 0: this call alone against the threshold; skipped approval_window; a pass carries no wouldBe', async () => {
    const f = fixture();
    await f.watch('window', { n: 101 });
    expect(await lastAuthorized(f)).toMatchObject({ wouldBe: { outcome: 'hold', stage: 'rules' }, rulesFired: ['hold.threshold'], cumulativeSkipped: ['approval_window'] });
    await f.watch('window', { n: 100 });
    const pass = await lastAuthorized(f);
    expect(pass.wouldBe).toBeUndefined();
    expect(pass.cumulativeSkipped).toEqual(['approval_window']);
    expect(f.dispatched).toEqual(['window', 'window']);
  });

  it('a rolling cap: the measure alone against the cap; wouldBe deny rolling_cap; skipped rolling_cap', async () => {
    const f = fixture();
    await f.watch('capped', { n: 11 });
    expect(await lastAuthorized(f)).toMatchObject({ wouldBe: { outcome: 'deny', stage: 'rolling_cap' }, rulesFired: ['quota.rolling_cap'], cumulativeSkipped: ['rolling_cap'] });
    await f.watch('capped', { n: 10 });
    const pass = await lastAuthorized(f);
    expect(pass.wouldBe).toBeUndefined();
    expect(pass.cumulativeSkipped).toEqual(['rolling_cap']);
    expect(f.dispatched).toEqual(['capped', 'capped']);
  });

  it('a rolling cap in calls is never tripped by one call', async () => {
    const f = fixture();
    for (let i = 0; i < 5; i++) await f.watch('plain', { q: 'x' });
    const records = await f.authorized();
    expect(records).toHaveLength(5);
    for (const r of records) {
      expect(r.wouldBe).toBeUndefined();
      expect(r.cumulativeSkipped).toEqual(['rolling_cap']);
    }
  });

  it('a plan limit: this call alone; skipped plan_usage; over the limit is wouldBe deny plan', async () => {
    const f = fixture();
    const handle = await f.declare('planned');
    await f.watch('planned', { n: 50, plan_handle: handle });
    const pass = await lastAuthorized(f);
    expect(pass.wouldBe).toBeUndefined();
    expect(pass.cumulativeSkipped).toEqual(['plan_usage']);
    await f.watch('planned', { n: 51, plan_handle: handle });
    // The 51 came from the cap, not from the agent's request: the generic over-cap rule.
    expect(await lastAuthorized(f)).toMatchObject({ wouldBe: { outcome: 'deny', stage: 'plan' }, rulesFired: ['plan.over_cap_limit'], cumulativeSkipped: ['plan_usage'] });
    expect(f.dispatched).toEqual(['planned', 'planned']);
  });

  it('a would-be refusal before the cumulative checks lists none of them (no plan; a failed parse)', async () => {
    const f = fixture();
    await f.watch('planned', { n: 1 });
    expect(await lastAuthorized(f)).toMatchObject({ wouldBe: { outcome: 'deny', stage: 'plan' }, rulesFired: ['plan.required'] });
    expect((await lastAuthorized(f)).cumulativeSkipped).toBeUndefined();
    await f.watch('window', {});
    expect((await lastAuthorized(f)).cumulativeSkipped).toBeUndefined();
  });

  it('all three at once are listed sorted; a tool with no cumulative check lists none', async () => {
    const f = fixture();
    const handle = await f.declare('both');
    await f.watch('both', { n: 5, plan_handle: handle });
    expect((await lastAuthorized(f)).cumulativeSkipped).toEqual(['approval_window', 'plan_usage', 'rolling_cap']);
    await f.watch('targeted', { id: 'a1', n: 5 });
    expect((await lastAuthorized(f)).cumulativeSkipped).toEqual(['approval_window']);
    const bare = fixture();
    // `always` has no window; a tool without an entry takes none either.
    await bare.watch('always', { n: 1 });
    expect((await lastAuthorized(bare)).cumulativeSkipped).toBeUndefined();
  });

  it('the first stage that would refuse decides: a rolling cap before the engine and the threshold', async () => {
    const f = fixture();
    const handle = await f.declare('both');
    await f.watch('both', { n: 11, plan_handle: handle });
    // 11 trips cap10 (stage 6) before the threshold (stage 7) is judged: approval_window is not listed.
    expect(await lastAuthorized(f)).toMatchObject({ wouldBe: { outcome: 'deny', stage: 'rolling_cap' }, cumulativeSkipped: ['plan_usage', 'rolling_cap'] });
  });
});

describe('WT-quotas: nothing is charged, reserved or read', () => {
  it('a script of calls that would exceed every cap cumulatively: none blocked, the stored usage unchanged', async () => {
    const f = fixture();
    // Real usage charged under enforce: 90 of the window's 100, 8 of the rolling cap's 10, one of the plan's 2 calls.
    const handle = await f.declare('both');
    expect((await f.enforce('window', { n: 90 })).outcome).toBe('allow');
    expect((await f.enforce('capped', { n: 8 })).outcome).toBe('allow');
    expect((await f.enforce('both', { n: 5, plan_handle: handle })).outcome).toBe('allow');
    // Enforce would hold, refuse, refuse:
    expect((await f.enforce('window', { n: 50 })).outcome).toBe('hold');
    expect((await f.enforce('capped', { n: 5 })).outcome).toBe('deny');
    const before = await f.state();
    expect(before).toContain('usage/');
    expect(before).toContain('rolling/');
    const ran = f.dispatched.length;
    const script: [string, Record<string, unknown>][] = [
      ['window', { n: 50 }], ['window', { n: 50 }], ['window', { n: 50 }],
      ['capped', { n: 5 }], ['capped', { n: 5 }], ['capped', { n: 5 }],
      ['both', { n: 5, plan_handle: handle }], ['both', { n: 5, plan_handle: handle }], ['both', { n: 5, plan_handle: handle }],
    ];
    for (const [tool, args] of script) {
      const out = await f.watch(tool, args);
      expect(out).toMatchObject({ stage: 9, outcome: 'allow' });
    }
    expect(f.dispatched.length).toBe(ran + script.length);
    // Every one passes alone: none carries a wouldBe.
    const watchRecords = (await f.authorized()).filter((r) => r.rulesFired.length === 0 && r.cumulativeSkipped !== undefined);
    expect(watchRecords.length).toBeGreaterThanOrEqual(script.length);
    expect(await f.state()).toBe(before);
  });

  it('a store spy: a watch decision reads and writes none of usage/, rolling/ or op/ (the plan record is read by the plan check, its stored usage unused)', async () => {
    const f = fixture();
    const handle = await f.declare('both');
    await f.enforce('both', { n: 5, plan_handle: handle });
    f.store.reads.length = 0;
    f.store.writes.length = 0;
    for (const [tool, args] of [
      ['window', { n: 5 }], ['capped', { n: 5 }], ['targeted', { id: 'a1', n: 5 }], ['plain', { q: 'x' }], ['both', { n: 5, plan_handle: handle }],
    ] as const) await f.watch(tool, args);
    const touched = [...f.store.reads, ...f.store.writes];
    expect(touched.filter((k) => /^(usage|rolling|op)\//.test(k))).toEqual([]);
    // Only the plan record (by its keyed handle) of the plan namespace; and no write but evidence.
    expect(f.store.reads.filter((k) => k.startsWith('plan/'))).toHaveLength(1);
    expect(f.store.writes.filter((k) => !k.startsWith('evidence/'))).toEqual([]);
  });

  it('a plan whose stored usage is spent still passes alone: the plan record is not charged either', async () => {
    const f = fixture();
    const handle = await f.declare('planned');
    expect((await f.enforce('planned', { n: 40, plan_handle: handle })).outcome).toBe('allow');
    // Enforce: 40 + 40 > 50.
    expect((await f.enforce('planned', { n: 40, plan_handle: handle })).outcome).toBe('deny');
    const before = await f.state();
    await f.watch('planned', { n: 40, plan_handle: handle });
    expect((await lastAuthorized(f)).wouldBe).toBeUndefined();
    expect(await f.state()).toBe(before);
  });
});

describe('WT-quotas: what an engine sees in watch', () => {
  it('usedInWindow 0, each target usedInWindow 0, plan.used zeros, and no remaining', async () => {
    const engine = recording();
    const f = fixture(engine);
    // Charge real usage under enforce first, so a zero can only come from not reading it.
    const handle = await f.declare('both');
    await f.enforce('window', { n: 90 });
    await f.enforce('targeted', { id: 'a1', n: 90 });
    await f.enforce('both', { n: 30, plan_handle: handle });
    engine.seen.length = 0;

    await f.watch('window', { n: 5 });
    await f.watch('targeted', { id: 'a1', n: 5 });
    await f.watch('both', { n: 5, plan_handle: handle });
    const [window, targeted, both] = engine.seen;
    expect(window).toMatchObject({ mode: 'watch', usedInWindow: 0 });
    expect(targeted!.target).toHaveLength(1);
    expect(targeted!.target![0]!.usedInWindow).toBe(0);
    // The keyed hash is what enforce gives for the same call.
    engine.seen.length = 0;
    await f.enforce('targeted', { id: 'a1', n: 5 });
    expect(engine.seen[0]!.target![0]!.usedInWindow).toBeGreaterThan(0);
    expect(engine.seen[0]!.target![0]!.hash).toBe(targeted!.target![0]!.hash);
    expect(both!.plan!.used).toEqual({ both: { calls: 0, measure: 0 } });
    expect(both!.plan!.limits).toEqual({ both: { calls: 2, measure: 50 } });
    expect(Object.hasOwn(both!, 'remaining')).toBe(false);
  });

  it('2.0 sets CallContext.remaining in neither mode (board decision 3, 2026-12-19): under a plan with limits, neither engine gets it', async () => {
    const engine = recording();
    const f = fixture(engine);
    const handle = await f.declare('planned');
    await f.watch('planned', { n: 5, plan_handle: handle });
    await f.enforce('planned', { n: 5, plan_handle: handle });
    expect(engine.seen.map((ctx) => [ctx.mode, ctx.plan?.limits, Object.hasOwn(ctx, 'remaining')])).toEqual([
      ['watch', { planned: { calls: 2, measure: 50 } }, false],
      ['enforce', { planned: { calls: 2, measure: 50 } }, false],
    ]);
  });
});
