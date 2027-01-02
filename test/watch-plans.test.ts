/**
 * Plans in watch mode (21A-19; contracts draft 2.3, A-16, B-21A-18, G21A-6): `declare_intent` in a watch copy creates the
 * plan as enforce would, and what enforce would hold or deny on risk is approved with `wouldBe`; its admission is judged
 * over watch's own keys; a call naming such a plan is forwarded with `wouldBe` deny `'plan'`; an enforce copy never uses
 * a plan a watch copy approved (`plan.watch_only`).
 *
 * The plan stores and pipelines are built for real over one memory store, so a watch copy and an enforce copy share it as
 * two copies of one deployment do. The run on approval and the reconcile retry are in `run-on-approval.test.ts` and
 * `reservation.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { StrictSchema } from '../src/canonical.js';
import type { GateMode, Principal } from '../src/contracts.js';
import type { CallContext, Decision, PlanContext, RiskEngine } from '../src/engine/risk-engine.js';
import { isFencedBatch, isOrdinaryBatch } from '../src/evidence/buffer.js';
import { newDecisionId, PLAN_HINT_TEXTS } from '../src/pipeline/refusals.js';
import { createQuotas } from '../src/pipeline/reserve.js';
import { createPipeline } from '../src/pipeline/stages.js';
import type { PipelineOutcome } from '../src/pipeline/stages.js';
import { USER_ADMISSION_PREFIX, WATCH_DEPLOYMENT_ADMISSION_KEY, WATCH_USER_ADMISSION_PREFIX } from '../src/plans/admission.js';
import type { DeploymentAdmission, UserAdmission } from '../src/plans/admission.js';
import { createPlanStore, DEPLOYMENT_ADMISSION_KEY, expirePlansAtReset } from '../src/plans/plan-store.js';
import type { PlanHoldRecord, PlanRecord } from '../src/plans/plan-store.js';
import { isToolAllowed, snapshotRoleConfig } from '../src/roles.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import { createGateClock, createMemoryStateStore } from '../src/state/memory-store.js';
import type { MemoryStateStore } from '../src/state/memory-store.js';
import type { CallerEvidenceRecord, CommitBatch, StateStore } from '../src/state/store.js';
import type { ToolDefinition } from '../src/types.js';
import { testRing, textOf } from './support/counting-upstream.js';

const person = (subject: string): Principal =>
  Object.freeze({ kind: 'static', issuer: 'static', subject, tenant: 't', delegation: [], scopes: [], quotaKey: `q-${subject}`, userKey: `u-${subject}` }) as Principal;
const ALICE = person('alice');

const num = { type: 'integer' };
const SCHEMAS: Record<string, StrictSchema> = {
  delete_rows: { type: 'object', properties: { table: { type: 'string' }, rows: num }, required: ['table', 'rows'] },
  push_branch: { type: 'object', properties: { repo: { type: 'string' }, branch: { type: 'string' } }, required: ['repo', 'branch'] },
  audit_log: { type: 'object', properties: { rows: num }, required: ['rows'] },
  read_rows: { type: 'object', properties: { table: { type: 'string' } } },
  wipe: { type: 'object', properties: {} },
  hidden_tool: { type: 'object', properties: {} },
};
const NAMES = Object.keys(SCHEMAS);
const AGENT_TOOLS = ['delete_rows', 'push_branch', 'audit_log', 'read_rows', 'wipe'];

const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    delete_rows: { needsPlan: true, measure: { arg: '/rows', unit: 'rows' }, target: { arg: '/table', canonicalise: ['trim', 'casefold'], pattern: '^[a-z_]+$' } },
    push_branch: {
      needsPlan: true,
      target: { arg: ['/repo', '/branch'], canonicalise: ['trim'], pattern: ['^[a-z0-9-]+$', '^[A-Za-z0-9/._-]+$'], sensitive: true, onVariant: 'forward' },
    },
    // Measured, and its cap sets no measure limit: always held (plan.no_measure_cap).
    audit_log: { needsPlan: true, measure: { arg: '/rows', unit: 'rows' } },
    read_rows: { needsPlan: false },
    wipe: { needsPlan: true, forbiddenFor: ['agent'] },
    hidden_tool: { needsPlan: true },
  },
  planApproverRole: 'platform-lead',
  planCaps: { '*': { tools: { delete_rows: { calls: 5, measure: 100 }, audit_log: { calls: 3 } }, maxExpiresInSeconds: 3600 } },
};

const T0 = Date.UTC(2026, 11, 16, 9);

/** An engine that answers plans as told and allows calls. */
function planEngine(answer: () => { outcome: 'allow' | 'deny' | 'hold'; approverRole?: string; ids?: string[] }): RiskEngine & { readonly seen: PlanContext[] } {
  const seen: PlanContext[] = [];
  const decide = (ctx: { decisionId: string; policyHash: Decision['policyHash'] }): Decision => {
    const a = answer();
    return {
      outcome: a.outcome, decisionId: ctx.decisionId, policyHash: ctx.policyHash, engine: { name: 'pe', version: '1' }, scores: {},
      rulesFired: (a.ids ?? ['risk.plan']).map((id) => ({ id })),
      ...(a.outcome === 'hold' ? { hold: { reason: 'r', ...(a.approverRole === undefined ? {} : { approverRole: a.approverRole }) } } : {}),
    };
  };
  return {
    name: 'pe', version: '1', seen,
    evaluateCall: (ctx: CallContext): Decision => ({ outcome: 'allow', decisionId: ctx.decisionId, policyHash: ctx.policyHash, engine: { name: 'pe', version: '1' }, scores: {}, rulesFired: [] }),
    evaluatePlan(ctx: PlanContext): Decision {
      seen.push(ctx);
      return decide(ctx);
    },
  };
}

interface Options {
  readonly engine?: RiskEngine;
  readonly rulebook?: Rulebook;
  readonly admission?: NonNullable<Rulebook['admission']>;
  /** The journal's question (D9, a newer generation) and the clock alarm, as the gate gives the plan store. */
  readonly journal?: () => { readonly rule: string } | undefined;
  readonly clockAlarm?: () => boolean;
  /** What the plan stores write through, over the shared memory store (a failing commit). */
  readonly wrap?: (memory: MemoryStateStore) => StateStore;
}

function fixture(options: Options = {}) {
  let time = T0;
  const clock = createGateClock({ wall: () => time });
  const store = createMemoryStateStore({ clock });
  const ring = testRing();
  const tools: ToolDefinition[] = NAMES.map((name) => ({ name, description: name, inputSchema: SCHEMAS[name] as ToolDefinition['inputSchema'] }));
  const roles = snapshotRoleConfig({ agent: { tools: AGENT_TOOLS }, lead: { tools: '*' }, 'platform-lead': { tools: [] }, 'mail-admin': { tools: [] } }, NAMES, { mode: 'enforce', allowAll: false });
  const source = { ...(options.rulebook ?? RULEBOOK), ...(options.admission === undefined ? {} : { admission: options.admission }) } as Rulebook;
  const rulebook = normaliseRulebook(source, { tools, roles, mode: 'enforce', keys: true, warn: () => undefined });
  const policy = policyHash(rulebook);
  const isVisible = (tool: string, role: string | undefined): boolean => isToolAllowed(tool, role, roles);
  // One principal key for both copies, as the copies of a deployment share the deployment's keys.
  const principalRing = testRing();
  const storeOf = (mode: GateMode) =>
    createPlanStore({
      store: options.wrap?.(store) ?? store, contentKey: () => ring, principalKey: () => principalRing, rulebook, policyHash: policy, isVisible, toolNames: new Set(NAMES),
      riskEngine: options.engine, mode, now: () => clock.now(),
      ...(options.journal === undefined ? {} : { journalRefuses: options.journal }),
      ...(options.clockAlarm === undefined ? {} : { clockRefuses: options.clockAlarm }),
    });
  const watchPlans = storeOf('watch');
  const enforcePlans = storeOf('enforce');
  const quotas = createQuotas({ store, contentKey: () => ring, rulebook, policyHash: policy, now: () => clock.now() });
  const dispatched: string[] = [];
  const pipelineOf = (mode: GateMode) =>
    createPipeline({
      mode, schemas: new Map(Object.entries(SCHEMAS)), isVisible, rulebook, policyHash: policy, plans: mode === 'watch' ? watchPlans : enforcePlans,
      riskEngine: options.engine, now: () => clock.now(),
      hooks: { ...quotas.hooks, admitHold: () => ({ content: [{ type: 'text', text: 'held' }] }) },
      dispatch: async (call): Promise<CallToolResult> => (dispatched.push(call.tool), { content: [{ type: 'text', text: `ran ${call.tool}` }] }),
    });
  const watch = pipelineOf('watch');
  const enforce = pipelineOf('enforce');
  const signal = new AbortController().signal;
  let n = 0;
  // Sequential IDs, so the evidence keys (by decision ID) come back in the order of the decisions.
  const nextId = (): string => `dec_${String(n++).padStart(22, '0')}`;
  const input = (tool: string, args: unknown, who: Principal) => ({ decisionId: nextId(), principal: who, role: 'agent', tool, args, now: clock.now(), signal });
  const scan = async <T>(prefix: string): Promise<[string, T][]> => {
    const out: [string, T][] = [];
    for await (const [key, entry] of store.scan(prefix, { fresh: true })) out.push([key, entry.value as T]);
    return out;
  };
  return {
    ring,
    store, dispatched, watchPlans, enforcePlans, scan, advance: (ms: number) => void (time += ms),
    declareIn: (plans: ReturnType<typeof storeOf>, args: unknown, who = ALICE) => plans.declare({ decisionId: nextId(), principal: who, role: 'agent', args }),
    declare: (args: unknown, who = ALICE) => watchPlans.declare({ decisionId: nextId(), principal: who, role: 'agent', args }),
    watchCall: (tool: string, args: unknown, who = ALICE): Promise<PipelineOutcome> => watch(input(tool, args, who)),
    enforceCall: (tool: string, args: unknown, who = ALICE): Promise<PipelineOutcome> => enforce(input(tool, args, who)),
    async planRecords(): Promise<CallerEvidenceRecord[]> {
      return (await scan<CallerEvidenceRecord>('evidence/')).map(([, v]) => v).filter((v) => v.phase === 'plan');
    },
    async authorized(): Promise<CallerEvidenceRecord[]> {
      return (await scan<CallerEvidenceRecord>('evidence/')).map(([, v]) => v).filter((v) => v.phase === 'authorized');
    },
  };
}

const body = (result: CallToolResult): Record<string, unknown> => JSON.parse(textOf(result)) as Record<string, unknown>;
const denied = (result: CallToolResult): boolean => result.isError === true && textOf(result).startsWith('Plan denied.');

describe('WT plans: what enforce would have held or denied is approved with wouldBe (§2.3 rows 4 to 6)', () => {
  it('a plan within every cap: approved, no wouldBe, the record v: 2 with watch.wouldBe null and cumulativeSkipped plan_admission', async () => {
    const f = fixture();
    const answer = body(await f.declare({ goal: 'g', tools: ['delete_rows'], limits: { delete_rows: { max_calls: 2, max_measure: 10 } } }));
    expect(answer.status).toBe('approved');
    const [[, plan]] = await f.scan<PlanRecord>('plan/');
    expect(plan).toMatchObject({ v: 2, status: 'approved', watch: { wouldBe: null } });
    const [record] = await f.planRecords();
    expect(record).toMatchObject({ outcome: 'allow', rulesFired: [], cumulativeSkipped: ['plan_admission'] });
    expect(record!.wouldBe).toBeUndefined();
  });

  it('row 5: above a cap (plan.above_cap) is approved with wouldBe hold plan_caps; no hold, no event, no approver asked', async () => {
    const f = fixture();
    const answer = body(await f.declare({ goal: 'g', tools: ['delete_rows'], limits: { delete_rows: { max_measure: 101 } } }));
    expect(answer.status).toBe('approved');
    const [[, plan]] = await f.scan<PlanRecord>('plan/');
    expect(plan).toMatchObject({ v: 2, status: 'approved', watch: { wouldBe: 'hold' } });
    expect(plan.holdKey).toBeUndefined();
    expect(await f.scan('hold/')).toEqual([]);
    expect(await f.scan('hold-request/')).toEqual([]);
    const [record] = await f.planRecords();
    expect(record).toMatchObject({ outcome: 'allow', rulesFired: ['plan.above_cap'], wouldBe: { outcome: 'hold', stage: 'plan_caps' }, cumulativeSkipped: ['plan_admission'] });
    expect(f.watchPlans.metrics()).toMatchObject({ plansApproved: 1, plansHeld: 0 });
  });

  it('row 5: a tool with no cap (plan.no_cap) and a measured tool whose cap has no measure (plan.no_measure_cap): wouldBe hold plan_caps', async () => {
    const f = fixture();
    expect(body(await f.declare({ goal: 'g', tools: ['push_branch'], limits: { push_branch: { max_calls: 1 } }, targets: { push_branch: [['app', 'main']] } })).status).toBe('approved');
    expect(body(await f.declare({ goal: 'g', tools: ['audit_log'] })).status).toBe('approved');
    const records = await f.planRecords();
    expect(records.map((r) => [r.rulesFired, r.wouldBe])).toEqual([
      [['plan.no_cap'], { outcome: 'hold', stage: 'plan_caps' }],
      [['plan.no_measure_cap'], { outcome: 'hold', stage: 'plan_caps' }],
    ]);
    expect((await f.scan<PlanRecord>('plan/')).map(([, p]) => p.watch)).toEqual([{ wouldBe: 'hold' }, { wouldBe: 'hold' }]);
  });

  it('row 4: a sensitive target without targets is approved with wouldBe deny plan_targets', async () => {
    const f = fixture();
    expect(body(await f.declare({ goal: 'g', tools: ['push_branch'] })).status).toBe('approved');
    const [record] = await f.planRecords();
    expect(record).toMatchObject({ outcome: 'allow', rulesFired: ['plan.sensitive_without_targets'], wouldBe: { outcome: 'deny', stage: 'plan_targets' } });
    expect((await f.scan<PlanRecord>('plan/'))[0]![1].watch).toEqual({ wouldBe: 'deny' });
  });

  it('row 4 does not end the loop: a later tool\'s refusing check still decides, and nothing is stored', async () => {
    const f = fixture();
    // `wipe` is forbidden for the role; `push_branch` first would have returned in enforce at the sensitive check.
    const refused = await f.declare({ goal: 'g', tools: ['push_branch', 'wipe'] });
    expect(denied(refused)).toBe(true);
    expect(await f.scan('plan/')).toEqual([]);
    const [record] = await f.planRecords();
    expect(record).toMatchObject({ outcome: 'deny', rulesFired: ['plan.tool_forbidden'] });
    expect(record!.wouldBe).toBeUndefined();
    // Enforce stops at the first failing tool, whatever it is.
    const g = fixture();
    expect(denied(await g.declareIn(g.enforcePlans, { goal: 'g', tools: ['push_branch', 'wipe'] }))).toBe(true);
    expect((await g.planRecords())[0]).toMatchObject({ rulesFired: ['plan.sensitive_without_targets'] });
  });

  it.each([
    ['plan.tool_not_visible', { goal: 'g', tools: ['hidden_tool'] }],
    ['plan.tool_forbidden', { goal: 'g', tools: ['wipe'] }],
    ['plan.no_measure', { goal: 'g', tools: ['read_rows'], limits: { read_rows: { max_measure: 3 } } }],
    ['plan.no_target', { goal: 'g', tools: ['read_rows'], targets: { read_rows: ['x'] } }],
    ['plan.target_shape', { goal: 'g', tools: ['push_branch'], targets: { push_branch: ['app'] } }],
    ['plan.target_pattern', { goal: 'g', tools: ['delete_rows'], targets: { delete_rows: ['Not A Table!'] } }],
    ['plan.invalid_request', { goal: 3 }],
  ])('row 2 and 3: %s is refused in watch as in enforce', async (rule, args) => {
    const w = fixture();
    expect(denied(await w.declare(args))).toBe(true);
    expect(await w.scan('plan/')).toEqual([]);
    expect((await w.planRecords())[0]).toMatchObject({ outcome: 'deny', rulesFired: [rule] });
    const e = fixture();
    expect(denied(await e.declareIn(e.enforcePlans, args))).toBe(true);
    expect((await e.planRecords())[0]).toMatchObject({ outcome: 'deny', rulesFired: [rule] });
  });

  it('row 6: an engine deny on a plan within the caps is wouldBe deny plan_engine, the engine\'s rule IDs kept after plan.engine_deny', async () => {
    const engine = planEngine(() => ({ outcome: 'deny', ids: ['risk.a', 'risk.b'] }));
    const f = fixture({ engine });
    expect(body(await f.declare({ goal: 'g', tools: ['read_rows'] })).status).toBe('approved');
    const [record] = await f.planRecords();
    expect(record).toMatchObject({ outcome: 'allow', rulesFired: ['plan.engine_deny', 'risk.a', 'risk.b'], wouldBe: { outcome: 'deny', stage: 'plan_engine' } });
    expect((await f.scan<PlanRecord>('plan/'))[0]![1].watch).toEqual({ wouldBe: 'deny' });
    expect(engine.seen[0]!.mode).toBe('watch');
  });

  it('row 6: an engine deny overrides a caps hold', async () => {
    const f = fixture({ engine: planEngine(() => ({ outcome: 'deny' })) });
    expect(body(await f.declare({ goal: 'g', tools: ['delete_rows'], limits: { delete_rows: { max_measure: 500 } } })).status).toBe('approved');
    expect((await f.planRecords())[0]).toMatchObject({ rulesFired: ['plan.engine_deny', 'risk.plan'], wouldBe: { outcome: 'deny', stage: 'plan_engine' } });
    expect((await f.scan<PlanRecord>('plan/'))[0]![1].watch).toEqual({ wouldBe: 'deny' });
  });

  it('row 6: an engine hold within the caps is wouldBe hold plan_engine; with a caps hold of the same role it stays plan_caps', async () => {
    let role: string | undefined;
    const f = fixture({ engine: planEngine(() => ({ outcome: 'hold', ...(role === undefined ? {} : { approverRole: role }) })) });
    expect(body(await f.declare({ goal: 'g', tools: ['read_rows'] })).status).toBe('approved');
    expect((await f.planRecords())[0]).toMatchObject({ rulesFired: ['risk.plan'], wouldBe: { outcome: 'hold', stage: 'plan_engine' } });
    role = 'platform-lead';
    expect(body(await f.declare({ goal: 'g', tools: ['delete_rows'], limits: { delete_rows: { max_measure: 500 } } })).status).toBe('approved');
    expect((await f.planRecords())[1]).toMatchObject({ rulesFired: ['plan.above_cap', 'risk.plan'], wouldBe: { outcome: 'hold', stage: 'plan_caps' } });
    expect(await f.scan('hold/')).toEqual([]);
  });

  it('row 6: plan.approvers_incompatible is wouldBe deny plan_engine, the engine\'s IDs kept after it', async () => {
    const f = fixture({ engine: planEngine(() => ({ outcome: 'hold', approverRole: 'mail-admin', ids: ['risk.x'] })) });
    expect(body(await f.declare({ goal: 'g', tools: ['delete_rows'], limits: { delete_rows: { max_measure: 500 } } })).status).toBe('approved');
    expect((await f.planRecords())[0]).toMatchObject({ rulesFired: ['plan.approvers_incompatible', 'risk.x'], wouldBe: { outcome: 'deny', stage: 'plan_engine' } });
    expect((await f.scan<PlanRecord>('plan/'))[0]![1].watch).toEqual({ wouldBe: 'deny' });
  });

  it('row 6: plan.no_approver (an engine hold, no rulebook, no role named) is wouldBe deny plan_engine', async () => {
    const store = createMemoryStateStore();
    const plans = createPlanStore({
      store, contentKey: () => testRing(), rulebook: undefined, policyHash: 'sha384:none' as never, isVisible: () => true, toolNames: new Set(NAMES), mode: 'watch',
      riskEngine: planEngine(() => ({ outcome: 'hold', ids: ['risk.y'] })),
    });
    expect(body(await plans.declare({ decisionId: newDecisionId(), principal: ALICE, role: undefined, args: { goal: 'g', tools: ['read_rows'] } })).status).toBe('approved');
    const records: CallerEvidenceRecord[] = [];
    for await (const [, entry] of store.scan('evidence/')) records.push(entry.value as CallerEvidenceRecord);
    expect(records[0]).toMatchObject({ rulesFired: ['plan.no_approver'], wouldBe: { outcome: 'deny', stage: 'plan_engine' } });
  });

  it('the first refusing stage decides: a sensitive target without targets is plan_targets, and the engine is not asked', async () => {
    const engine = planEngine(() => ({ outcome: 'deny' }));
    const f = fixture({ engine });
    expect(body(await f.declare({ goal: 'g', tools: ['push_branch'] })).status).toBe('approved');
    expect((await f.planRecords())[0]).toMatchObject({ wouldBe: { outcome: 'deny', stage: 'plan_targets' } });
    expect(engine.seen).toEqual([]);
  });

  it('an enforce copy refuses what a watch copy approved (rows 4 to 6), and holds the caps case', async () => {
    const f = fixture();
    expect(denied(await f.declareIn(f.enforcePlans, { goal: 'g', tools: ['push_branch'] }))).toBe(true);
    expect(body(await f.declareIn(f.enforcePlans, { goal: 'g', tools: ['delete_rows'], limits: { delete_rows: { max_measure: 101 } } })).status).toBe('held');
    expect((await f.scan<PlanHoldRecord>('hold/')).length).toBe(1);
    expect((await f.scan<PlanRecord>('plan/'))[0]![1].watch).toBeUndefined();
  });
});

describe('plan.no_limit: a plan with no number of calls where no cap gives one', () => {
  // `delete_rows` (measured) has no cap here; `audit_log` keeps a cap without a measure.
  const NO_CAP: Rulebook = { ...RULEBOOK, planCaps: { '*': { tools: { audit_log: { calls: 3 } }, maxExpiresInSeconds: 3600 } } };
  const NONE = { goal: 'g', tools: ['delete_rows'] };

  it.each([
    ['no limits', NONE],
    ['only max_measure', { ...NONE, limits: { delete_rows: { max_measure: 5 } } }],
    ['a number for another tool only', { goal: 'g', tools: ['audit_log', 'delete_rows'], limits: { audit_log: { max_calls: 1 } } }],
  ])('enforce, %s: Plan denied and nothing more; no hold, no engine, a rate token taken, the above-cap allowance unused', async (_name, args) => {
    const engine = planEngine(() => ({ outcome: 'allow' }));
    const f = fixture({ rulebook: NO_CAP, engine });
    const refused = await f.declareIn(f.enforcePlans, args);
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toMatch(/^Plan denied\. \(decision dec_[0-9]{22}\)$/);
    expect(await f.scan('plan/')).toEqual([]);
    expect(await f.scan('hold/')).toEqual([]);
    expect(await f.scan('hold-request/')).toEqual([]);
    expect(engine.seen).toEqual([]);
    const [record] = await f.planRecords();
    expect(record).toMatchObject({ outcome: 'deny', rulesFired: ['plan.no_limit'] });
    expect(record!.wouldBe).toBeUndefined();
    const [[, user]] = await f.scan<UserAdmission>(USER_ADMISSION_PREFIX);
    expect(user.rate!.tokens).toBeLessThan(20);
    expect(user.aboveCap).toEqual([]);
    expect(user.holds).toEqual([]);
  });

  it('is judged after every tool: a rule that refuses inside the loop decides first, in both modes', async () => {
    for (const mode of ['enforce', 'watch'] as const) {
      const f = fixture({ rulebook: NO_CAP });
      const plans = mode === 'enforce' ? f.enforcePlans : f.watchPlans;
      expect(denied(await f.declareIn(plans, { goal: 'g', tools: ['delete_rows', 'wipe'] }))).toBe(true);
      expect((await f.planRecords())[0]).toMatchObject({ rulesFired: ['plan.tool_forbidden'] });
    }
    const f = fixture({ rulebook: NO_CAP });
    expect(denied(await f.declareIn(f.enforcePlans, { goal: 'g', tools: ['delete_rows', 'push_branch'] }))).toBe(true);
    expect((await f.planRecords())[0]).toMatchObject({ rulesFired: ['plan.sensitive_without_targets'] });
  });

  it('watch: approved with wouldBe deny plan_caps, and the engine is not asked', async () => {
    const engine = planEngine(() => ({ outcome: 'deny' }));
    const f = fixture({ rulebook: NO_CAP, engine });
    expect(body(await f.declare(NONE)).status).toBe('approved');
    expect((await f.planRecords())[0]).toMatchObject({ outcome: 'allow', rulesFired: ['plan.no_limit'], wouldBe: { outcome: 'deny', stage: 'plan_caps' } });
    expect((await f.scan<PlanRecord>('plan/'))[0]![1].watch).toEqual({ wouldBe: 'deny' });
    expect(engine.seen).toEqual([]);
    expect(await f.scan('hold/')).toEqual([]);
  });

  it('watch: sensitive targets (row 4) come first', async () => {
    const f = fixture({ rulebook: NO_CAP });
    expect(body(await f.declare({ goal: 'g', tools: ['delete_rows', 'push_branch'], limits: { push_branch: { max_calls: 1 } } })).status).toBe('approved');
    expect((await f.planRecords())[0]).toMatchObject({ rulesFired: ['plan.sensitive_without_targets'], wouldBe: { outcome: 'deny', stage: 'plan_targets' } });
  });

  it('max_calls and no cap is held under plan.no_cap, max_measure or not', async () => {
    const f = fixture({ rulebook: NO_CAP });
    const reply = body(await f.declareIn(f.enforcePlans, { ...NONE, limits: { delete_rows: { max_calls: 2 } } }));
    expect(reply.status).toBe('held');
    expect((await f.planRecords())[0]).toMatchObject({ outcome: 'hold', rulesFired: ['plan.no_cap'] });
  });

  it('a cap and no max_calls takes the cap\'s number; a cap without a measure stays plan.no_measure_cap', async () => {
    const f = fixture();
    expect(body(await f.declareIn(f.enforcePlans, NONE)).status).toBe('approved');
    expect((await f.scan<PlanRecord>('plan/'))[0]![1].limits).toEqual({ delete_rows: { calls: 5, measure: 100 } });
    const g = fixture();
    expect(body(await g.declareIn(g.enforcePlans, { goal: 'g', tools: ['audit_log'] })).status).toBe('held');
    expect((await g.planRecords())[0]).toMatchObject({ rulesFired: ['plan.no_measure_cap'] });
  });

  it('a tool that needs no plan, and a deployment without a rulebook, need no number', async () => {
    const f = fixture({ rulebook: NO_CAP });
    expect(body(await f.declareIn(f.enforcePlans, { goal: 'g', tools: ['read_rows'] })).status).toBe('approved');
    const plans = createPlanStore({
      store: createMemoryStateStore(), contentKey: () => testRing(), rulebook: undefined, policyHash: 'sha384:none' as never,
      isVisible: () => true, toolNames: new Set(NAMES), mode: 'enforce',
    });
    expect(body(await plans.declare({ decisionId: newDecisionId(), principal: ALICE, role: undefined, args: { goal: 'g', tools: ['delete_rows'] } })).status).toBe('approved');
  });
});

describe('WT plans: a watch copy\'s own admission (§2.3 row 7, A-16)', () => {
  const limits = (admission: Partial<NonNullable<Rulebook['admission']>>): NonNullable<Rulebook['admission']> =>
    ({ openPlans: 32, pendingHolds: 32, perMinute: 1, burst: 20, deploymentWide: 10_000, ...admission });
  const userKeys = async (f: ReturnType<typeof fixture>, prefix: string) => (await f.scan<UserAdmission>(prefix)).map(([key]) => key);

  it('watch records under admission/watch/ only: a plan writes admission/watch/user/<person> and admission/watch/deployment, never enforce\'s keys', async () => {
    const f = fixture();
    expect(body(await f.declare({ goal: 'g', tools: ['read_rows'] })).status).toBe('approved');
    expect((await userKeys(f, WATCH_USER_ADMISSION_PREFIX)).length).toBe(1);
    expect(await userKeys(f, USER_ADMISSION_PREFIX)).toEqual([]);
    expect(await f.store.get(DEPLOYMENT_ADMISSION_KEY, { fresh: true })).toBeUndefined();
    const deployment = (await f.store.get<DeploymentAdmission>(WATCH_DEPLOYMENT_ADMISSION_KEY, { fresh: true }))!.value;
    // A watch plan weighs 1: one entry in one bucket.
    expect(Object.values(deployment.buckets)).toEqual([1]);
    const user = (await f.scan<UserAdmission>(WATCH_USER_ADMISSION_PREFIX))[0]![1];
    expect(user.open).toHaveLength(1);
    expect(user.holds).toEqual([]);
    expect(user.aboveCap).toEqual([]);
  });

  it('a plan enforce would hold weighs 1 and holds nothing: no pending hold, no above-cap instant', async () => {
    const f = fixture();
    await f.declare({ goal: 'g', tools: ['delete_rows'], limits: { delete_rows: { max_measure: 500 } } });
    const user = (await f.scan<UserAdmission>(WATCH_USER_ADMISSION_PREFIX))[0]![1];
    expect(user.holds).toEqual([]);
    expect(user.aboveCap).toEqual([]);
    expect(Object.values((await f.store.get<DeploymentAdmission>(WATCH_DEPLOYMENT_ADMISSION_KEY, { fresh: true }))!.value.buckets)).toEqual([1]);
  });

  it('plan.above_cap_limit and plan.pending_hold_limit never fire in watch: they describe holds, which watch makes none of', async () => {
    const f = fixture({ admission: limits({ pendingHolds: 1 }) });
    for (let i = 0; i < 4; i += 1) {
      expect(body(await f.declare({ goal: 'g', tools: ['delete_rows'], limits: { delete_rows: { max_measure: 500 } } })).status).toBe('approved');
    }
    // Enforce, over the same store, holds the first and refuses the second for the pending-hold limit.
    expect(body(await f.declareIn(f.enforcePlans, { goal: 'g', tools: ['delete_rows'], limits: { delete_rows: { max_measure: 500 } } })).status).toBe('held');
    expect(denied(await f.declareIn(f.enforcePlans, { goal: 'g', tools: ['delete_rows'], limits: { delete_rows: { max_measure: 500 } } }))).toBe(true);
    expect((await f.planRecords()).filter((r) => r.rulesFired[0] === 'plan.pending_hold_limit')).toHaveLength(1);
  });

  it('plan.open_limit: judged against watch\'s own open plans; the refusal is recorded and counted', async () => {
    const f = fixture({ admission: limits({ openPlans: 2 }) });
    expect(body(await f.declare({ goal: 'g', tools: ['read_rows'] })).status).toBe('approved');
    expect(body(await f.declare({ goal: 'g', tools: ['read_rows'] })).status).toBe('approved');
    expect(denied(await f.declare({ goal: 'g', tools: ['read_rows'] }))).toBe(true);
    expect(f.watchPlans.metrics().refusals).toMatchObject({ 'plan.open_limit': 1 });
    expect((await f.planRecords()).at(-1)).toMatchObject({ outcome: 'deny', rulesFired: ['plan.open_limit'] });
    expect((await f.scan('plan/')).length).toBe(2);
    // Enforce's own count is separate: it still admits.
    expect(body(await f.declareIn(f.enforcePlans, { goal: 'g', tools: ['read_rows'] })).status).toBe('approved');
  });

  it('plan.deployment_limit: watch\'s deployment record bounds watch plans and never enforce\'s capacity', async () => {
    const f = fixture({ admission: limits({ deploymentWide: 2 }) });
    const [bob, carol] = [person('bob'), person('carol')];
    expect(body(await f.declare({ goal: 'g', tools: ['read_rows'] }, ALICE)).status).toBe('approved');
    expect(body(await f.declare({ goal: 'g', tools: ['read_rows'] }, bob)).status).toBe('approved');
    expect(denied(await f.declare({ goal: 'g', tools: ['read_rows'] }, carol))).toBe(true);
    expect((await f.planRecords()).at(-1)).toMatchObject({ rulesFired: ['plan.deployment_limit'] });
    // Enforce still has all of its capacity, and filling it doesn't take watch's.
    expect(await f.store.get(DEPLOYMENT_ADMISSION_KEY, { fresh: true })).toBeUndefined();
    expect(body(await f.declareIn(f.enforcePlans, { goal: 'g', tools: ['read_rows'] }, ALICE)).status).toBe('approved');
    expect(body(await f.declareIn(f.enforcePlans, { goal: 'g', tools: ['read_rows'] }, bob)).status).toBe('approved');
    expect(denied(await f.declareIn(f.enforcePlans, { goal: 'g', tools: ['read_rows'] }, carol))).toBe(true);
    const enforceCount = Object.values((await f.store.get<DeploymentAdmission>(DEPLOYMENT_ADMISSION_KEY, { fresh: true }))!.value.buckets).reduce((a, b) => a + b, 0);
    const watchCount = Object.values((await f.store.get<DeploymentAdmission>(WATCH_DEPLOYMENT_ADMISSION_KEY, { fresh: true }))!.value.buckets).reduce((a, b) => a + b, 0);
    expect([enforceCount, watchCount]).toEqual([2, 2]);
  });

  it('plan.rate_limit: a refusal takes a creation-rate token from watch\'s record, as in enforce, and the rate is judged on it', async () => {
    const f = fixture({ admission: limits({ burst: 2 }) });
    // An invalid request is refused and takes a token; so does the plan.
    expect(denied(await f.declare({ goal: 3 }))).toBe(true);
    const keys = await userKeys(f, WATCH_USER_ADMISSION_PREFIX);
    expect(keys).toHaveLength(1);
    expect(((await f.store.get<UserAdmission>(keys[0]!, { fresh: true }))!.value).rate.tokens).toBe(1);
    expect(body(await f.declare({ goal: 'g', tools: ['read_rows'] })).status).toBe('approved');
    expect(denied(await f.declare({ goal: 'g', tools: ['read_rows'] }))).toBe(true);
    expect((await f.planRecords()).at(-1)).toMatchObject({ rulesFired: ['plan.rate_limit'] });
    expect(await userKeys(f, USER_ADMISSION_PREFIX)).toEqual([]);
    // Enforce's bucket for the same person is untouched and full.
    expect(body(await f.declareIn(f.enforcePlans, { goal: 'g', tools: ['read_rows'] })).status).toBe('approved');
    expect(((await f.scan<UserAdmission>(USER_ADMISSION_PREFIX))[0]![1]).rate.tokens).toBe(1);
  });

  it('a clock reset moves a watch person\'s open-plan entries as it moves enforce\'s (their expiry is bounded by the same instants)', async () => {
    const f = fixture();
    await f.declare({ goal: 'g', tools: ['read_rows'], expires_in_seconds: 600 });
    const [[key, before]] = await f.scan<UserAdmission>(WATCH_USER_ADMISSION_PREFIX);
    const expiresAt = before.open[0]!.expiresAt;
    // The gate's time was at `mark` once, past the plan's expiry, and has gone back to `to`, before it.
    expect(await expirePlansAtReset(f.store, f.ring, { mark: expiresAt + 5_000, to: expiresAt - 5_000 })).toBe(1);
    expect(((await f.store.get<UserAdmission>(key, { fresh: true }))!.value).open[0]!.expiresAt).toBe(expiresAt - 5_000);
  });

  it('a watch plan enforce would have held or denied is not an unused auto-approved plan (no unused-burst alert for it)', async () => {
    const f = fixture();
    await f.declare({ goal: 'g', tools: ['delete_rows'], limits: { delete_rows: { max_measure: 500 } } });
    await f.declare({ goal: 'g', tools: ['read_rows'] });
    const user = (await f.scan<UserAdmission>(WATCH_USER_ADMISSION_PREFIX))[0]![1];
    expect(user.open.map((o) => o.auto)).toEqual([false, true]);
  });
});

describe('WT plans: calls with watch plans (§2.1 row 6, §2.3 "The disposition is stored")', () => {
  const planOf = async (f: ReturnType<typeof fixture>, args: unknown): Promise<string> => body(await f.declare(args)).plan_handle as string;

  it('a would-be held plan: plan.pending, wouldBe deny plan, forwarded; a plan enforce approves: forwarded clean', async () => {
    const f = fixture();
    const held = await planOf(f, { goal: 'g', tools: ['delete_rows'], limits: { delete_rows: { max_measure: 500 } } });
    const fine = await planOf(f, { goal: 'g', tools: ['delete_rows'] });
    const args = (plan_handle: string) => ({ table: 'users', rows: 1, plan_handle });
    expect(textOf(await f.watchCall('delete_rows', args(held)))).toBe('ran delete_rows');
    expect(textOf(await f.watchCall('delete_rows', args(fine)))).toBe('ran delete_rows');
    expect(f.dispatched).toEqual(['delete_rows', 'delete_rows']);
    const records = await f.authorized();
    expect(records[0]).toMatchObject({ outcome: 'allow', rulesFired: ['plan.pending'], wouldBe: { outcome: 'deny', stage: 'plan' } });
    expect(records[1]!.wouldBe).toBeUndefined();
  });

  it('a would-be denied plan is plan.unknown, forwarded, wouldBe deny plan (enforce would have no plan)', async () => {
    const f = fixture({ engine: planEngine(() => ({ outcome: 'deny' })) });
    const handle = await planOf(f, { goal: 'g', tools: ['delete_rows'] });
    expect(textOf(await f.watchCall('delete_rows', { table: 'users', rows: 1, plan_handle: handle }))).toBe('ran delete_rows');
    expect(await f.authorized()).toHaveLength(1);
    expect((await f.authorized())[0]).toMatchObject({ outcome: 'allow', rulesFired: ['plan.unknown'], wouldBe: { outcome: 'deny', stage: 'plan' } });
    expect(f.dispatched).toEqual(['delete_rows']);
  });

  it('a would-be held plan answers plan.pending even once expired', async () => {
    const f = fixture({ engine: planEngine(() => ({ outcome: 'allow' })) });
    const handle = await planOf(f, { goal: 'g', tools: ['delete_rows'], limits: { delete_rows: { max_measure: 500 } }, expires_in_seconds: 60 });
    f.advance(120_000);
    await f.watchCall('delete_rows', { table: 'users', rows: 1, plan_handle: handle });
    expect((await f.authorized())[0]).toMatchObject({ rulesFired: ['plan.pending'] });
  });

  it('an enforce plan (no watch) is checked in a watch copy as enforce checks it, its usage read as zero', async () => {
    const f = fixture();
    const handle = body(await f.declareIn(f.enforcePlans, { goal: 'g', tools: ['delete_rows'] })).plan_handle as string;
    expect(textOf(await f.watchCall('delete_rows', { table: 'users', rows: 1, plan_handle: handle }))).toBe('ran delete_rows');
    expect((await f.authorized())[0]!.wouldBe).toBeUndefined();
  });
});

describe('WT plans: a watch call\'s records name the plan it would have used (board decision 5, 2026-12-19)', () => {
  /** The `authorized` and `completed` records, in decision order, as `[phase, planId]`. */
  const named = async (f: ReturnType<typeof fixture>): Promise<[string, string | null][]> =>
    (await f.scan<CallerEvidenceRecord>('evidence/'))
      .map(([, v]) => v)
      .filter((v) => v.phase === 'authorized' || v.phase === 'completed')
      .map((v) => [v.phase, v.planId]);

  it('a watch plan, and an enforce plan a watch copy sees: both records name it, as an enforce copy\'s records name the enforce plan', async () => {
    const f = fixture();
    const watchPlan = body(await f.declare({ goal: 'g', tools: ['delete_rows'] })).plan_handle as string;
    const enforcePlan = body(await f.declareIn(f.enforcePlans, { goal: 'g', tools: ['delete_rows'] })).plan_handle as string;
    const [watchId, enforceId] = (await f.planRecords()).map((r) => r.planId);
    expect(watchId).toMatch(/^plan_[A-Za-z0-9_-]{22}$/);
    expect(enforceId).toMatch(/^plan_[A-Za-z0-9_-]{22}$/);
    const args = (plan_handle: string) => ({ table: 'users', rows: 1, plan_handle });
    await f.watchCall('delete_rows', args(watchPlan));
    await f.watchCall('delete_rows', args(enforcePlan));
    await f.enforceCall('delete_rows', args(enforcePlan));
    expect(f.dispatched).toEqual(['delete_rows', 'delete_rows', 'delete_rows']);
    expect(await named(f)).toEqual([
      ['authorized', watchId], ['completed', watchId],
      ['authorized', enforceId], ['completed', enforceId],
      ['authorized', enforceId], ['completed', enforceId],
    ]);
  });

  it('no usable plan names none: a would-be held plan (plan.pending) and a target the plan doesn\'t name (plan.target_not_in_plan) write null on both records', async () => {
    const f = fixture();
    const held = body(await f.declare({ goal: 'g', tools: ['delete_rows'], limits: { delete_rows: { max_measure: 500 } } })).plan_handle as string;
    const narrow = body(await f.declare({ goal: 'g', tools: ['delete_rows'], targets: { delete_rows: ['users'] } })).plan_handle as string;
    await f.watchCall('delete_rows', { table: 'users', rows: 1, plan_handle: held });
    await f.watchCall('delete_rows', { table: 'orders', rows: 1, plan_handle: narrow });
    expect((await f.authorized()).map((r) => r.rulesFired)).toEqual([['plan.pending'], ['plan.target_not_in_plan']]);
    expect(await named(f)).toEqual([['authorized', null], ['completed', null], ['authorized', null], ['completed', null]]);
  });
});

describe('WT plans: plan.watch_only in an enforce copy (G21A-6)', () => {
  it('a plan a watch copy approved is refused by an enforce copy with the expired hint; nothing is delivered; a fresh declaration works', async () => {
    const f = fixture();
    const handle = body(await f.declare({ goal: 'g', tools: ['delete_rows'] })).plan_handle as string;
    const refused = await f.enforceCall('delete_rows', { table: 'users', rows: 1, plan_handle: handle });
    expect(refused).toMatchObject({ outcome: 'deny', stage: 6, rulesFired: ['plan.watch_only'] });
    expect(textOf(refused).replace(/\s*\(decision dec_[A-Za-z0-9_-]+\)/, '')).toBe(PLAN_HINT_TEXTS.expired);
    expect(f.dispatched).toEqual([]);
    const fresh = body(await f.declareIn(f.enforcePlans, { goal: 'g', tools: ['delete_rows'] })).plan_handle as string;
    expect(textOf(await f.enforceCall('delete_rows', { table: 'users', rows: 1, plan_handle: fresh }))).toBe('ran delete_rows');
    expect(f.dispatched).toEqual(['delete_rows']);
  });

  it('the plan check refuses it right after the policy check: an expired watch plan is plan.expired, a policy change plan.policy_changed, and an other principal\'s watch plan the generic unknown', async () => {
    const f = fixture();
    const handle = body(await f.declare({ goal: 'g', tools: ['delete_rows'], expires_in_seconds: 60 })).plan_handle as string;
    const query = { handle, principal: ALICE, role: 'agent', tool: 'delete_rows', args: { table: 'users', rows: 1 }, measure: 1, policyHash: (await f.scan<PlanRecord>('plan/'))[0]![1].policyHash, now: T0 };
    expect(await f.enforcePlans.check(query)).toMatchObject({ ok: false, rule: 'plan.watch_only', hint: 'expired' });
    expect(await f.enforcePlans.check({ ...query, policyHash: 'sha384:other' as never })).toMatchObject({ rule: 'plan.policy_changed' });
    expect(await f.enforcePlans.check({ ...query, now: T0 + 61_000 })).toMatchObject({ rule: 'plan.expired' });
    expect(await f.enforcePlans.check({ ...query, principal: person('mallory') })).toMatchObject({ rule: 'plan.other_principal_or_closed' });
    // The watch copy itself reads it as a plan enforce would approve.
    expect(await f.watchPlans.check(query)).toMatchObject({ ok: true });
  });
});

describe('WT plans: rows 0, 1 and 8 as in enforce (§2.3, §2.7)', () => {
  const SIMPLE = { goal: 'g', tools: ['delete_rows'] };
  const planBatch = (b: CommitBatch): boolean => Object.keys(b.put).some((k) => k.startsWith('plan/'));
  const admissionKeys = async (f: ReturnType<typeof fixture>): Promise<string[]> => (await f.scan('admission/')).map(([key]) => key);

  it.each(['evidence.buffer_full', 'journal.disk_low', 'journal.failed', 'journal.superseded'])(
    'row 0, under %s: refused before anything is read, no creation-rate token taken, counted under its rule, its record written',
    async (rule) => {
      const f = fixture({ journal: () => ({ rule }) });
      expect(denied(await f.declare(SIMPLE))).toBe(true);
      // A request that wouldn't parse is refused for the journal's reason, not its own: nothing was read.
      expect(denied(await f.declare('garbage'))).toBe(true);
      expect(await admissionKeys(f)).toEqual([]);
      expect(await f.scan('plan/')).toEqual([]);
      expect(f.watchPlans.metrics().refusals).toEqual({ [rule]: 2 });
      expect((await f.planRecords()).map((r) => [r.outcome, r.rulesFired])).toEqual([['deny', [rule]], ['deny', [rule]]]);
    },
  );

  it('row 1: the clock alarm refuses a declaration in watch, with its record, and takes nothing', async () => {
    const f = fixture({ clockAlarm: () => true });
    const answer = await f.declare(SIMPLE);
    expect(answer.isError).toBe(true);
    expect(await admissionKeys(f)).toEqual([]);
    expect((await f.planRecords()).map((r) => r.rulesFired)).toEqual([['clock.unavailable']]);
  });

  it.each([
    ['evidence_unavailable:buffer', 'evidence.buffer_full'],
    ['evidence_unavailable:failed', 'journal.failed'],
    ['superseded', 'journal.superseded'],
    ['something_else', 'plan.store_refused'],
  ])('row 8: a commit answering %s is a refusal under %s, with its record, the batch never written', async (conflict, rule) => {
    const f = fixture({
      wrap: (memory) => ({
        ...memory, get: memory.get.bind(memory), scan: memory.scan.bind(memory),
        commit: async (batch, opts) => {
          if (planBatch(batch)) return { ok: false as const, conflict: conflict as never };
          // The journal's answer to the refusal's own batch (21A-fix16; draft 1.7, 2.7): once superseded, every fenced
          // batch is refused `superseded`; under D9 the buffer refuses every ordinary batch and lets a refusal through.
          if (conflict === 'superseded' && isFencedBatch(batch)) return { ok: false as const, conflict: 'superseded' as const };
          if (conflict.startsWith('evidence_unavailable:') && isOrdinaryBatch(batch)) return { ok: false as const, conflict: conflict as never };
          return memory.commit(batch, opts);
        },
      }),
    });
    expect(denied(await f.declare(SIMPLE))).toBe(true);
    expect(f.watchPlans.metrics().refusals).toEqual({ [rule]: 1 });
    expect(await f.scan('plan/')).toEqual([]);
    expect((await f.planRecords()).map((r) => r.rulesFired)).toEqual([[rule]]);
    // D9's causes and a newer generation take no creation-rate token, as at row 0: only the record.
    if (conflict !== 'something_else') expect(await admissionKeys(f)).toEqual([]);
  });

  it('row 8: a commit that timed out answers UNAVAILABLE in watch too: no record, no token, no handle', async () => {
    const f = fixture({
      wrap: (memory) => ({
        ...memory, get: memory.get.bind(memory), scan: memory.scan.bind(memory),
        commit: async (batch, opts) => (planBatch(batch) ? { ok: false as const, conflict: 'durable_timeout' as const } : memory.commit(batch, opts)),
      }),
    });
    const answer = await f.declare(SIMPLE);
    expect(answer.isError).toBe(true);
    expect(textOf(answer)).not.toMatch(/plan_handle/);
    expect(await f.scan('plan/')).toEqual([]);
    expect(await f.planRecords()).toEqual([]);
    expect(await admissionKeys(f)).toEqual([]);
  });
});
