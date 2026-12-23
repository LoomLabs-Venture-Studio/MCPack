/**
 * Watch mode's pipeline, stage by stage (21A-17a; contracts draft 2.1, 2.2, 2.4, 2.7; WT-verdicts, part 1):
 * what enforce would refuse on risk is recorded as `wouldBe` and forwarded; the rows the draft marks Refused still
 * refuse, and nothing is dispatched for them. Quotas, stage 8's predictions and the `'record'` prediction are
 * 21A-17b's, plans in watch 21A-19's; they are not tested here.
 *
 * The pipeline is built for real over a memory store (`createQuotas`, so the `authorized` records are the ones a
 * deployment writes), with a counting dispatch standing in for the upstream.
 */
import { describe, expect, it } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { canonicalise } from '../src/canonical.js';
import type { StrictSchema } from '../src/canonical.js';
import { PERSISTED_LIMITS } from '../src/contracts.js';
import type { Principal } from '../src/contracts.js';
import type { Decision, RiskEngine } from '../src/engine/risk-engine.js';
import { callArgHash, createQuotas } from '../src/pipeline/reserve.js';
import { createPipeline } from '../src/pipeline/stages.js';
import type { PipelineHooks, PipelineOutcome, PlanLookup, StagedCall } from '../src/pipeline/stages.js';
import type { GateMode } from '../src/contracts.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import { createHoldAdmission, createHoldPrediction } from '../src/holds/admit.js';
import { createHoldStore } from '../src/holds/hold-store.js';
import { createGateClock, createMemoryStateStore } from '../src/state/memory-store.js';
import type { MemoryStateStore } from '../src/state/memory-store.js';
import { evidenceKey, recordBytesOf } from '../src/state/records.js';
import type { CallerEvidenceRecord } from '../src/state/store.js';
import type { ToolDefinition } from '../src/types.js';
import { testRing } from './support/counting-upstream.js';

const PRINCIPAL: Principal = Object.freeze({
  kind: 'static', issuer: 'static', subject: 's', tenant: 't', delegation: [], scopes: [], quotaKey: 'b', userKey: 'u',
}) as Principal;

const RING = testRing();
const text = { type: 'string', maxLength: 200 };
const TOOLS: ToolDefinition[] = [
  { name: 'free', inputSchema: { type: 'object', properties: { q: text } } },
  { name: 'closed', inputSchema: { type: 'object', properties: { q: text }, additionalProperties: false } },
  { name: 'delete_rows', inputSchema: { type: 'object', properties: { table: text, limit: { type: 'integer' }, where: text }, required: ['table', 'limit'] } },
  { name: 'export_rows', inputSchema: { type: 'object', properties: { table: text, rows: { type: 'integer' } }, required: ['table'] } },
  { name: 'lookup', inputSchema: { type: 'object', properties: { name: text, n: { type: 'integer' } }, required: ['name'] } },
  { name: 'drop_db', inputSchema: { type: 'object', properties: { name: text } } },
  { name: 'hidden', inputSchema: { type: 'object', properties: {} } },
  // 21A-17b: arguments with no length bound, a target per recipient, and a tool under a rolling cap.
  { name: 'big', inputSchema: { type: 'object', properties: { note: { type: 'string' } } } },
  { name: 'mail', inputSchema: { type: 'object', properties: { to: { type: 'array', items: { type: 'string' } } }, required: ['to'] } },
  { name: 'metered', inputSchema: { type: 'object', properties: { note: { type: 'string' } } } },
];
const ROLES = { owner: { tools: '*' as const }, lead: { tools: '*' as const }, viewer: { tools: '*' as const } };
const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    free: { needsPlan: false },
    closed: { needsPlan: false },
    hidden: { needsPlan: false },
    delete_rows: {
      needsPlan: true, effect: 'delete rows',
      measure: { arg: '/limit', unit: 'rows' },
      hold: { approvalThreshold: 1_000, approverRole: 'owner', when: [{ id: 'rows.no_where', arg: '/where', op: 'notExists' }] },
      denyIf: [{ id: 'rows.system_table', arg: '/table', op: 'matches', value: '^(pg_|sys_)' }],
    },
    export_rows: { needsPlan: false, effect: 'export', measure: { arg: '/rows', unit: 'rows' } },
    // A target the gate would refuse in another spelling, and a measure that is optional in the schema.
    lookup: {
      needsPlan: false, effect: 'lookup', measure: { arg: '/n', unit: 'rows' },
      target: { arg: '/name', canonicalise: ['trim', 'casefold'], pattern: '^[a-z]+$', onVariant: 'refuse' },
    },
    drop_db: { needsPlan: true, effect: 'drop', forbiddenFor: ['viewer'] },
    big: { needsPlan: false, effect: 'note' },
    mail: {
      needsPlan: false, effect: 'mail', measure: { arg: '/to', of: 'length', unit: 'recipients' },
      target: { arg: '/to', each: true, canonicalise: ['trim', 'casefold'], pattern: '^[a-z0-9]+$' },
    },
    metered: { needsPlan: false },
  },
  planApproverRole: 'lead',
  planCaps: {},
  rollingCaps: [{ id: 'meter', tools: ['metered'], windowSeconds: 60, calls: 10 }],
};
const RB = normaliseRulebook(RULEBOOK, { tools: TOOLS, roles: ROLES, mode: 'enforce', keys: true, warn: () => undefined });
const HASH = policyHash(RB);
const SCHEMAS = new Map(TOOLS.map((t) => [t.name, t.inputSchema as StrictSchema]));
const PLAN_VIEW = Object.freeze({ id: 'p', tools: ['delete_rows', 'drop_db'], limits: {}, used: {}, targets: {}, expiresAt: 10 });
/** `pln_live` is usable; `pln_old` is expired; everything else is unknown. */
const PLANS: PlanLookup = {
  check: ({ handle }) =>
    handle === 'pln_live'
      ? { ok: true, plan: PLAN_VIEW }
      : handle === 'pln_old'
        ? { ok: false, hint: 'expired', rule: 'plan.expired' }
        : { ok: false, hint: 'invalid', rule: 'plan.unknown' },
};

/** An engine that answers `outcome` with one rule, and counts its calls and the modes it was told. */
function engineOf(outcome: Decision['outcome'], id = `test.${outcome}`): RiskEngine & { calls: number; modes: string[] } {
  const engine = {
    name: 'test', version: '1', calls: 0, modes: [] as string[],
    evaluateCall(ctx: { decisionId: string; policyHash: Decision['policyHash']; mode?: GateMode }): Decision {
      engine.calls += 1;
      engine.modes.push(String(ctx.mode));
      return {
        outcome, decisionId: ctx.decisionId, policyHash: ctx.policyHash, engine: { name: 'test', version: '1' },
        scores: {}, rulesFired: outcome === 'allow' ? [] : [{ id }],
      };
    },
  };
  return engine;
}

interface Built {
  call(tool: string, args: unknown, role?: string, principal?: Principal): Promise<PipelineOutcome>;
  readonly memory: MemoryStateStore;
  readonly dispatched: StagedCall[];
  evidence(): Promise<CallerEvidenceRecord[]>;
  readonly alarm: { active: boolean };
}

function build(
  opts: {
    mode?: GateMode; engine?: RiskEngine; hooks?: PipelineHooks; rulebook?: boolean; journalRule?: () => string | undefined;
    /** 21A-17b: the evidence profile, and stage 8's prediction over a real hold store (with the roles its records may name). */
    profile?: 'raw' | 'facts'; holds?: { readonly roles?: readonly string[] };
  } = {},
): Built {
  const mode = opts.mode ?? 'watch';
  const now = Date.UTC(2026, 11, 16, 9);
  const memory = createMemoryStateStore({ clock: createGateClock({ wall: () => now }) });
  const rulebook = opts.rulebook === false ? undefined : RB;
  const quotas = createQuotas({
    store: memory, contentKey: () => RING, rulebook, policyHash: HASH, now: () => now,
    ...(opts.profile === undefined ? {} : { evidence: { profile: opts.profile, facts: () => null } }),
  });
  const holdStore = opts.holds === undefined ? undefined : createHoldStore({ store: memory, contentKey: () => RING, requestKey: () => testRing(), now: () => now });
  const dispatched: StagedCall[] = [];
  const alarm = { active: false };
  const run = createPipeline({
    mode,
    schemas: SCHEMAS,
    isVisible: (tool) => tool !== 'hidden',
    rulebook,
    policyHash: HASH,
    riskEngine: opts.engine,
    plans: PLANS,
    now: () => now,
    clockRefuses: () => alarm.active,
    hooks: {
      ...quotas.hooks,
      ...(holdStore === undefined
        ? {}
        : { predictHold: createHoldPrediction(holdStore, { rulebook, policyHash: HASH, evidenceProfile: opts.profile ?? 'facts', roles: opts.holds?.roles ?? [] }) }),
      ...(opts.journalRule === undefined ? {} : { journal: () => ((rule) => (rule === undefined ? undefined : { rule }))(opts.journalRule!()) }),
      ...opts.hooks,
    },
    dispatch: async (call): Promise<CallToolResult> => {
      dispatched.push(call);
      return { content: [{ type: 'text', text: `ran ${call.tool}` }] };
    },
  });
  let n = 0;
  return {
    dispatched,
    alarm,
    memory,
    call: (tool, args, role = 'owner', principal = PRINCIPAL) =>
      run({ decisionId: `dec_${String(n++).padStart(22, '0')}`, principal, role, tool, args, signal: new AbortController().signal }),
    async evidence() {
      const out: CallerEvidenceRecord[] = [];
      for await (const [, entry] of memory.scan('evidence/')) if ('principalKey' in (entry.value as object)) out.push(entry.value as CallerEvidenceRecord);
      return out;
    },
  };
}

const authorized = (records: readonly CallerEvidenceRecord[], at: number): CallerEvidenceRecord =>
  records.filter((r) => r.phase === 'authorized')[at]!;
const LIVE = { plan_handle: 'pln_live' };
const REFUSED_TEXT = /^Refused\. \(decision dec_/;

describe('WT-verdicts: what enforce would refuse on risk is recorded and forwarded', () => {
  /** [what the call is, tool, arguments, the verdict, the rules]. */
  const SCRIPT: readonly (readonly [string, string, Record<string, unknown>, { outcome: string; stage: string }, readonly string[]])[] = [
    ['a strict-parse failure (a required argument is missing)', 'delete_rows', { table: 'users', ...LIVE }, { outcome: 'deny', stage: 'arguments' }, ['args.missing_required']],
    ['a target in another spelling where the rule refuses variants', 'lookup', { name: ' Bob ', n: 1 }, { outcome: 'deny', stage: 'arguments' }, ['target.variant']],
    ['a target that fails its pattern', 'lookup', { name: 'bob9', n: 1 }, { outcome: 'deny', stage: 'arguments' }, ['target.pattern']],
    ['a measure that is absent', 'export_rows', { table: 'users' }, { outcome: 'deny', stage: 'arguments' }, ['measure.missing']],
    ['a measure that is not a non-negative integer', 'export_rows', { table: 'users', rows: -1 }, { outcome: 'deny', stage: 'arguments' }, ['measure.invalid']],
    ['a plan-gated call with no plan', 'delete_rows', { table: 'users', limit: 1, where: 'id=1' }, { outcome: 'deny', stage: 'plan' }, ['plan.required']],
    ['a plan handle that is not a string', 'delete_rows', { table: 'users', limit: 1, where: 'id=1', plan_handle: 7 }, { outcome: 'deny', stage: 'plan' }, ['plan.handle_not_string']],
    ['an unknown plan', 'delete_rows', { table: 'users', limit: 1, where: 'id=1', plan_handle: 'pln_x' }, { outcome: 'deny', stage: 'plan' }, ['plan.unknown']],
    ['an expired plan', 'delete_rows', { table: 'users', limit: 1, where: 'id=1', plan_handle: 'pln_old' }, { outcome: 'deny', stage: 'plan' }, ['plan.expired']],
    ['a rule that denies', 'delete_rows', { table: 'pg_roles', limit: 1, where: 'id=1', ...LIVE }, { outcome: 'deny', stage: 'rules' }, ['rows.system_table']],
    ['a rule that holds', 'delete_rows', { table: 'users', limit: 1, ...LIVE }, { outcome: 'hold', stage: 'rules' }, ['rows.no_where']],
  ];

  it.each(SCRIPT)('%s: forwarded with its wouldBe and rules', async (_name, tool, args, would, rules) => {
    const b = build();
    const outcome = await b.call(tool, args);
    expect(outcome).toMatchObject({ stage: 9, outcome: 'allow' });
    expect(b.dispatched.map((c) => c.tool)).toEqual([tool]);
    const record = authorized(await b.evidence(), 0);
    expect(record).toMatchObject({ phase: 'authorized', outcome: 'allow', wouldBe: would, rulesFired: [...rules] });
    // Quotas (21A-17b): a call that got past its plan check was judged on its own for the plan's limits, and one
    // that got past the deny rules for the approval threshold; watch's quotas are in test/watch-quotas.test.ts.
    const reached: Record<string, readonly string[]> = {
      'rows.system_table': ['plan_usage'],
      'rows.no_where': ['approval_window', 'plan_usage'],
    };
    expect(record.cumulativeSkipped).toEqual(reached[rules[0]!]);
  });

  it('a clock alarm is forwarded with wouldBe deny clock, only for a plan-gated tool', async () => {
    const b = build();
    b.alarm.active = true;
    expect((await b.call('delete_rows', { table: 'users', limit: 1, where: 'id=1', ...LIVE })).outcome).toBe('allow');
    expect((await b.call('export_rows', { table: 'users', rows: 1 })).outcome).toBe('allow');
    const records = (await b.evidence()).filter((r) => r.phase === 'authorized');
    expect(records[0]).toMatchObject({ wouldBe: { outcome: 'deny', stage: 'clock' }, rulesFired: ['clock.unavailable'] });
    expect(records[1]).not.toHaveProperty('wouldBe');
    expect(b.dispatched).toHaveLength(2);
  });

  it('an engine that denies, and one that holds, give wouldBe with the engine as the stage', async () => {
    const deny = build({ engine: engineOf('deny') });
    await deny.call('export_rows', { table: 'users', rows: 1 });
    expect(authorized(await deny.evidence(), 0)).toMatchObject({ wouldBe: { outcome: 'deny', stage: 'engine' }, rulesFired: ['test.deny'] });
    const hold = build({ engine: engineOf('hold') });
    await hold.call('export_rows', { table: 'users', rows: 1 });
    expect(authorized(await hold.evidence(), 0)).toMatchObject({ wouldBe: { outcome: 'hold', stage: 'engine' }, rulesFired: ['test.hold'] });
    expect(deny.dispatched).toHaveLength(1);
    expect(hold.dispatched).toHaveLength(1);
  });

  it('the strictest outcome wins: a rule hold and an engine deny give deny at the engine, with every hit; two holds give the first holder', async () => {
    const both = build({ engine: engineOf('deny') });
    await both.call('delete_rows', { table: 'users', limit: 1, ...LIVE });
    expect(authorized(await both.evidence(), 0)).toMatchObject({ wouldBe: { outcome: 'deny', stage: 'engine' }, rulesFired: ['test.deny', 'rows.no_where'] });
    const holds = build({ engine: engineOf('hold') });
    await holds.call('delete_rows', { table: 'users', limit: 1, ...LIVE });
    expect(authorized(await holds.evidence(), 0)).toMatchObject({ wouldBe: { outcome: 'hold', stage: 'rules' }, rulesFired: ['rows.no_where', 'test.hold'] });
    expect([both.dispatched.length, holds.dispatched.length]).toEqual([1, 1]);
  });

  it('a watch hold\'s rules are enforce\'s held record\'s (draft 4): the holders\' IDs in firing order without repeats, never an allowing engine\'s hits (21A-fix16)', async () => {
    const answering = (outcome: Decision['outcome'], ids: readonly string[]): RiskEngine => ({
      name: 'second', version: '1',
      evaluateCall: (ctx) => ({
        outcome, decisionId: ctx.decisionId, policyHash: ctx.policyHash, engine: { name: 'second', version: '1' }, scores: {}, rulesFired: ids.map((id) => ({ id })),
      }),
    });
    const args = { table: 'users', limit: 1, ...LIVE };
    /** The `held` record enforce writes for the call, through the real stage 8 over a hold store. */
    const enforceHeld = async (engine: RiskEngine): Promise<CallerEvidenceRecord> => {
      const now = Date.UTC(2026, 11, 16, 9);
      const memory = createMemoryStateStore({ clock: createGateClock({ wall: () => now }) });
      const request = testRing();
      const holdStore = createHoldStore({ store: memory, contentKey: () => RING, requestKey: () => request, now: () => now });
      const quotas = createQuotas({ store: memory, contentKey: () => RING, rulebook: RB, policyHash: HASH, now: () => now });
      // A plan that outlives the hold, so the hold is stored.
      const plans: PlanLookup = { check: () => ({ ok: true, plan: { ...PLAN_VIEW, expiresAt: now + 3_600_000 } }) };
      const run = createPipeline({
        mode: 'enforce', schemas: SCHEMAS, isVisible: () => true, rulebook: RB, policyHash: HASH, riskEngine: engine, plans, now: () => now,
        hooks: { ...quotas.hooks, admitHold: createHoldAdmission(holdStore, { rulebook: RB, policyHash: HASH, evidenceProfile: 'facts', roles: [] }) },
        dispatch: async (): Promise<CallToolResult> => ({ content: [] }),
      });
      const outcome = await run({ decisionId: `dec_${'0'.repeat(22)}`, principal: PRINCIPAL, role: 'owner', tool: 'delete_rows', args, signal: new AbortController().signal });
      expect(outcome).toMatchObject({ stage: 8, outcome: 'hold' });
      for await (const [, entry] of memory.scan('evidence/')) if ((entry.value as CallerEvidenceRecord).phase === 'held') return entry.value as CallerEvidenceRecord;
      throw new Error('no held record');
    };
    // [the configured engine, the held record's rules]; the rule engine holds on `rows.no_where` (no `where`).
    const cases: readonly (readonly [RiskEngine, readonly string[]])[] = [
      // An allowing engine's hits are no reason the call is held, nor are seventeen of them (cut to 16 by its cap).
      [answering('allow', ['info.only']), ['rows.no_where']],
      [answering('allow', Array.from({ length: 17 }, (_, i) => `info.${i}`)), ['rows.no_where']],
      // A rule ID two holders fire is listed once, where it first fired.
      [answering('hold', ['rows.no_where', 'test.hold']), ['rows.no_where', 'test.hold']],
    ];
    for (const [engine, rules] of cases) {
      const held = await enforceHeld(engine);
      expect(held.rulesFired).toEqual(rules);
      const b = build({ engine, holds: {} });
      expect((await b.call('delete_rows', args)).outcome).toBe('allow');
      const record = authorized(await b.evidence(), 0);
      expect(record).toMatchObject({ wouldBe: { outcome: 'hold', stage: 'rules' } });
      expect(record.rulesFired).toEqual(held.rulesFired);
      // Only the holders' lists are what enforce keeps, and none of them was cut.
      expect(record.cut).toBeUndefined();
      expect(held.cut).toBeUndefined();
    }
  });

  it('the first stage that would refuse decides, and no later stage is evaluated: a rule that denies runs no engine; a plan failure runs no engine', async () => {
    const engine = engineOf('deny');
    const b = build({ engine });
    await b.call('delete_rows', { table: 'pg_roles', limit: 1, where: 'id=1', ...LIVE });
    expect(engine.calls).toBe(0);
    await b.call('delete_rows', { table: 'users', limit: 1, where: 'id=1' });
    expect(engine.calls).toBe(0);
    await b.call('export_rows', { table: 'users' });
    expect(engine.calls).toBe(0);
    const records = (await b.evidence()).filter((r) => r.phase === 'authorized');
    expect(records.map((r) => r.wouldBe)).toEqual([
      { outcome: 'deny', stage: 'rules' },
      { outcome: 'deny', stage: 'plan' },
      { outcome: 'deny', stage: 'arguments' },
    ]);
  });

  it('an engine is told mode watch, and one that branches on it makes the prediction its own', async () => {
    const seen: string[] = [];
    const engine: RiskEngine = {
      name: 'modal', version: '1',
      evaluateCall(ctx): Decision {
        seen.push(String(ctx.mode));
        // Deny only a watch call: the engine's own prediction, whatever enforce would do.
        const outcome = ctx.mode === 'watch' ? 'deny' : 'allow';
        return { outcome, decisionId: ctx.decisionId, policyHash: ctx.policyHash, engine: { name: 'modal', version: '1' }, scores: {}, rulesFired: outcome === 'deny' ? [{ id: 'modal.watch' }] : [] };
      },
    };
    const watch = build({ engine });
    await watch.call('export_rows', { table: 'users', rows: 1 });
    expect(authorized(await watch.evidence(), 0)).toMatchObject({ wouldBe: { outcome: 'deny', stage: 'engine' }, rulesFired: ['modal.watch'] });
    const enforce = build({ mode: 'enforce', engine, hooks: { reserve: () => true } });
    expect((await enforce.call('export_rows', { table: 'users', rows: 1 })).outcome).toBe('allow');
    expect(seen).toEqual(['watch', 'enforce']);
  });

  it('wouldBe and cumulativeSkipped never appear in an enforce record, or when enforce would allow', async () => {
    const enforce = build({ mode: 'enforce' });
    await enforce.call('free', { q: 'x' });
    const watch = build();
    await watch.call('free', { q: 'x' });
    await watch.call('export_rows', { table: 'users', rows: 3 });
    for (const record of [...(await enforce.evidence()), ...(await watch.evidence())]) {
      expect(record).not.toHaveProperty('wouldBe');
      expect(record).not.toHaveProperty('cumulativeSkipped');
    }
  });

  it('there is one decision record per call, then its completion: no second record and no watch rule ID', async () => {
    const b = build();
    await b.call('delete_rows', { table: 'users', limit: 1 });
    const records = await b.evidence();
    expect(records.map((r) => r.phase).sort()).toEqual(['authorized', 'completed']);
    expect(records.every((r) => r.outcome === 'allow')).toBe(true);
    expect(records.flatMap((r) => r.rulesFired).filter((rule) => rule.startsWith('watch'))).toEqual([]);
    expect(records.find((r) => r.phase === 'completed')).not.toHaveProperty('wouldBe');
  });

  it('a strict-parse failure is forwarded as sent, and its argHash is the hash of the canonical form of the copy forwarded', async () => {
    const b = build();
    // Missing `limit`; key order not canonical.
    const sent = { where: 'id=1', table: 'users', plan_handle: 'pln_live', extra: { b: 1, a: 2 } };
    await b.call('delete_rows', sent);
    expect(Object.keys(b.dispatched[0]!.watch!.forward!)).toEqual(['where', 'table', 'extra']);
    const copy = canonicalise({ where: 'id=1', table: 'users', extra: { b: 1, a: 2 } });
    expect(b.dispatched[0]!.canonicalArgs).toBe(copy);
    expect(authorized(await b.evidence(), 0).argHash).toBe(callArgHash(RING, { canonicalArgs: copy } as StagedCall));
  });

  it('a strict-parse failure skips stages 6 and 7: no plan lookup, no engine', async () => {
    const engine = engineOf('deny');
    let lookups = 0;
    const b = build({ engine });
    // A plan handle that would be looked up, on arguments that fail the strict parse.
    const plans = PLANS.check.bind(PLANS);
    PLANS.check = (query) => ((lookups += 1), plans(query));
    try {
      await b.call('delete_rows', { table: 'users', plan_handle: 'pln_live' });
    } finally {
      PLANS.check = plans;
    }
    expect([lookups, engine.calls]).toEqual([0, 0]);
  });

  it('zero calls are blocked on risk over the whole script', async () => {
    const engine = engineOf('deny');
    const b = build({ engine });
    for (const [, tool, args] of SCRIPT) await b.call(tool, args);
    await b.call('free', { q: 'x' });
    expect(b.dispatched).toHaveLength(SCRIPT.length + 1);
    expect((await b.evidence()).filter((r) => r.phase === 'denied')).toEqual([]);
  });

  it('the records of a watch call are fitted by steps 1 to 7 (a watch authorized, its core always fits)', async () => {
    const engine: RiskEngine = {
      name: 'many', version: '1',
      evaluateCall: (ctx): Decision => ({
        outcome: 'deny', decisionId: ctx.decisionId, policyHash: ctx.policyHash, engine: { name: 'many', version: '1' }, scores: {},
        rulesFired: Array.from({ length: 20 }, (_, i) => ({ id: `many.r${String(i).padStart(2, '0')}`, severity: i === 7 ? ('critical' as const) : ('low' as const) })),
      }),
    };
    const b = build({ engine });
    await b.call('export_rows', { table: 'users', rows: 1 });
    const record = authorized(await b.evidence(), 0);
    expect(record.rulesFired).toHaveLength(16);
    // The deciding rule (the first critical hit) comes first, and the cut says the list was cut.
    expect(record.rulesFired[0]).toBe('many.r07');
    expect(record.cut).toEqual(['rulesFired']);
    expect(record.wouldBe).toEqual({ outcome: 'deny', stage: 'engine' });
  });
});

describe('WT-verdicts: the rows marked Refused refuse in watch, and the upstream sees nothing', () => {
  const REFUSED: readonly (readonly [string, (b: Built) => Promise<PipelineOutcome>, number, string[]])[] = [
    ['row 2: a role that cannot see the tool gets Unknown tool', (b) => b.call('hidden', {}), 2, ['role.not_visible']],
    ['row 4: forbiddenFor', (b) => b.call('drop_db', { name: 'x', ...LIVE }, 'viewer'), 4, ['rules.forbidden']],
    ['row 5: arguments that are not an object', (b) => b.call('free', 'text'), 5, ['args.not_object']],
    ['row 5: arguments that are an array', (b) => b.call('free', [1]), 5, ['args.not_object']],
    ['row 5: a forbidden key', (b) => b.call('free', JSON.parse('{"q":"x","__proto__":{"a":1}}')), 5, ['args.forbidden_key']],
    ['row 5: nesting past 64 levels', (b) => b.call('free', { q: 'x', deep: nest(70) }), 5, ['args.too_deep']],
    ['row 5: a value that is not finite', (b) => b.call('free', { q: 'x', n: Number.NaN }), 5, ['args.not_finite']],
    ['row 5: a value that is not JSON', (b) => b.call('free', { q: 'x', when: new Date(0) }), 5, ['args.wrong_type']],
    ['row 5: an unknown key where the schema is closed', (b) => b.call('closed', { q: 'x', other: 1 }), 5, ['args.unknown_key']],
    ['row 5: the same checks for a tool with a rulebook entry that fails nothing else', (b) => b.call('delete_rows', { table: 'users', limit: 1, where: 'x', extra: Number.POSITIVE_INFINITY, ...LIVE }), 5, ['args.not_finite']],
  ];
  const nest = (depth: number): unknown => (depth === 0 ? 1 : { a: nest(depth - 1) });

  it.each(REFUSED)('%s', async (_name, run, stage, rules) => {
    const b = build({ engine: engineOf('allow') });
    const outcome = await run(b);
    expect(outcome).toMatchObject({ stage, outcome: 'deny', rulesFired: rules });
    expect(b.dispatched).toEqual([]);
    expect((await b.evidence()).filter((r) => r.phase === 'authorized')).toEqual([]);
    const answer = (outcome.result.content[0] as { text: string }).text;
    expect(answer).toMatch(stage === 2 ? /^Unknown tool: hidden$/ : REFUSED_TEXT);
  });

  it('each always-on rule ID refuses before the strict parse, with the same answer in enforce', async () => {
    const cases: [string, unknown, string][] = [
      ['closed', 'text', 'args.not_object'],
      ['free', JSON.parse('{"q":"x","constructor":{}}'), 'args.forbidden_key'],
      ['free', { q: 'x', deep: nest(70) }, 'args.too_deep'],
      ['free', { q: 'x', n: Number.NaN }, 'args.not_finite'],
      ['free', { q: 'x', f: () => 1 }, 'args.wrong_type'],
      ['closed', { q: 'x', other: 1 }, 'args.unknown_key'],
    ];
    for (const [tool, args, rule] of cases) {
      // A tool without a rulebook entry: only the always-on checks judge its arguments, in either mode.
      const watch = build({ rulebook: false });
      const enforce = build({ mode: 'enforce', rulebook: false, hooks: { reserve: () => true } });
      const a = await watch.call(tool, args);
      const e = await enforce.call(tool, args);
      expect([a.outcome, a.rulesFired, a.stage]).toEqual([e.outcome, e.rulesFired, e.stage]);
      expect(a.rulesFired).toEqual([rule]);
      expect([watch.dispatched.length, enforce.dispatched.length]).toEqual([0, 0]);
    }
  });

  it('row 3: a hold_id check-back is answered read-only, whatever else was sent, and runs nothing', async () => {
    const seen: unknown[] = [];
    const b = build({
      engine: engineOf('allow'),
      hooks: {
        checkBack: (input) => (seen.push(input.holdId), { content: [{ type: 'text', text: 'HELD, for an enforce generation' }] }),
      },
    });
    const outcome = await b.call('delete_rows', { hold_id: 'hold_made_by_enforce' });
    expect(outcome).toMatchObject({ stage: 3, outcome: 'deny', rulesFired: ['hold.check_back'] });
    expect((outcome.result.content[0] as { text: string }).text).toBe('HELD, for an enforce generation');
    expect(seen).toEqual(['hold_made_by_enforce']);
    expect(b.dispatched).toEqual([]);
    expect(await b.evidence()).toEqual([]);
  });

  it('a plan-less call to a plan-required tool is forwarded with wouldBe deny plan (not refused)', async () => {
    const b = build();
    expect((await b.call('drop_db', { name: 'x' })).outcome).toBe('allow');
    expect(authorized(await b.evidence(), 0)).toMatchObject({ wouldBe: { outcome: 'deny', stage: 'plan' }, rulesFired: ['plan.required'] });
    expect(b.dispatched).toHaveLength(1);
  });
});

describe('D9 in watch (draft 2.7): the same refusal and rule as enforce, and nothing is dispatched', () => {
  const CAUSES = ['evidence.buffer_full', 'journal.disk_low', 'journal.failed', 'journal.durable_timeout', 'journal.superseded'] as const;

  it.each(CAUSES)('%s at the pipeline\'s question: refused at stage 9, the same rule as enforce, zero dispatches, whatever the call would have been', async (rule) => {
    const watch = build({ journalRule: () => rule });
    for (const [tool, args] of [
      ['export_rows', { table: 'users', rows: 1 }],
      ['delete_rows', { table: 'users', limit: 1, ...LIVE }],
      ['delete_rows', { table: 'users' }],
    ] as const) {
      expect(await watch.call(tool, args)).toMatchObject({ stage: 9, outcome: 'deny', rulesFired: [rule] });
    }
    expect(watch.dispatched).toEqual([]);
    expect(await watch.evidence()).toEqual([]);
    // Enforce asks the same question of a call that would run, and refuses it under the same rule.
    const enforce = build({ mode: 'enforce', journalRule: () => rule });
    expect(await enforce.call('export_rows', { table: 'users', rows: 1 })).toMatchObject({ outcome: 'deny', rulesFired: [rule] });
    expect(enforce.dispatched).toEqual([]);
  });

  const ROWS: readonly (readonly [string, string])[] = [
    ['evidence_unavailable:buffer', 'evidence.buffer_full'],
    ['evidence_unavailable:disk', 'journal.disk_low'],
    ['evidence_unavailable:failed', 'journal.failed'],
    ['journal_failed', 'journal.failed'],
    ['durable_timeout', 'journal.durable_timeout'],
    ['superseded', 'journal.superseded'],
  ];
  const isAuthorizing = (batch: { put: Record<string, unknown> }): boolean =>
    Object.entries(batch.put).some(([key, value]) => key.startsWith('evidence/') && (value as { phase?: string } | null)?.phase === 'authorized');

  it.each(ROWS)('at the commit: %s refuses with %s, in watch for a call that would be forwarded, and nothing is dispatched', async (conflict, rule) => {
    const now = Date.UTC(2026, 11, 16, 9);
    const memory = createMemoryStateStore({ clock: createGateClock({ wall: () => now }) });
    const store = {
      ...memory, get: memory.get.bind(memory), scan: memory.scan.bind(memory),
      commit: async (batch: Parameters<typeof memory.commit>[0], o?: Parameters<typeof memory.commit>[1]) =>
        isAuthorizing(batch as { put: Record<string, unknown> }) ? { ok: false as const, conflict } : memory.commit(batch, o),
    } as unknown as typeof memory;
    const quotas = createQuotas({ store, contentKey: () => RING, rulebook: RB, policyHash: HASH, now: () => now });
    const dispatched: string[] = [];
    const run = createPipeline({
      mode: 'watch', schemas: SCHEMAS, isVisible: () => true, rulebook: RB, policyHash: HASH, plans: PLANS, now: () => now, hooks: quotas.hooks,
      dispatch: async (call) => (dispatched.push(call.tool), { content: [{ type: 'text', text: 'ok' }] } as CallToolResult),
    });
    const outcome = await run({ decisionId: 'dec_a', principal: PRINCIPAL, role: 'owner', tool: 'export_rows', args: { table: 'users', rows: 1 }, signal: new AbortController().signal });
    expect(outcome).toMatchObject({ stage: 9, outcome: 'deny', rulesFired: [rule] });
    expect(dispatched).toEqual([]);
  });
});

describe('the hooks of a watch call', () => {
  it('a watch call never takes a reservation or the reconcile hook, and its operation ID is its decision ID', async () => {
    const calls = { reserve: 0, reconcile: 0 };
    const b = build({ hooks: { reserve: () => (calls.reserve += 1, true), reconcile: async () => (calls.reconcile += 1, undefined) } });
    expect((await b.call('export_rows', { table: 'users', rows: 1 })).outcome).toBe('allow');
    expect(calls).toEqual({ reserve: 0, reconcile: 0 });
    expect(b.dispatched[0]!.operationId).toBe(b.dispatched[0]!.decisionId);
  });

  it('an operation ID MCPack set on the request is ignored: no reconcile, a retry runs again', async () => {
    const calls = { reconcile: 0 };
    const now = Date.UTC(2026, 11, 16, 9);
    const memory = createMemoryStateStore({ clock: createGateClock({ wall: () => now }) });
    const quotas = createQuotas({ store: memory, contentKey: () => RING, rulebook: RB, policyHash: HASH, now: () => now });
    const ran: string[] = [];
    const run = createPipeline({
      mode: 'watch', schemas: SCHEMAS, isVisible: () => true, rulebook: RB, policyHash: HASH, plans: PLANS, now: () => now,
      hooks: { ...quotas.hooks, reconcile: async () => (calls.reconcile += 1, undefined) },
      dispatch: async (call) => (ran.push(call.operationId), { content: [{ type: 'text', text: 'ok' }] } as CallToolResult),
    });
    const again = (id: string) =>
      run({ decisionId: id, principal: PRINCIPAL, role: 'owner', tool: 'export_rows', args: { table: 'users', rows: 1 }, operationId: 'op-same', signal: new AbortController().signal });
    await again('dec_a');
    await again('dec_b');
    expect(ran).toEqual(['dec_a', 'dec_b']);
    expect(calls.reconcile).toBe(0);
  });
});

// ─── 21A-17b: stage 8's predictions, and the `'record'` prediction (contracts draft 2.1 row 8, 5.3) ──────────────────────

describe('WT-verdicts, part 2: stage 8 is not run; its checks that need no stored state give wouldBe deny hold', () => {
  const rule = (id: string, severity: 'low' | 'critical' = 'low') => ({ id, severity });
  /** An engine that holds, naming `role` (none when null), with these rule IDs. */
  const holder = (ids: readonly string[], role: string | null = 'lead', name = 'holder'): RiskEngine => ({
    name, version: '1',
    evaluateCall: (ctx): Decision => ({
      outcome: 'hold', decisionId: ctx.decisionId, policyHash: ctx.policyHash, engine: { name, version: '1' }, scores: {},
      rulesFired: ids.map((id) => rule(id)), hold: { reason: 'test', ...(role === null ? {} : { approverRole: role }) },
    }),
  });
  /** What the store holds under the hold prefixes: nothing may be sealed or stored. */
  const holdKeys = async (b: Built): Promise<string[]> => {
    const keys: string[] = [];
    for (const prefix of ['hold/', 'hold-request/', 'hold-dedupe/', 'outbox/', 'admission/']) for await (const [key] of b.memory.scan(prefix)) keys.push(key);
    return keys;
  };
  const ids = (n: number): string[] => Array.from({ length: n }, (_, i) => `r${String(i).padStart(2, '0')}`);

  /** [the check, the tool, its arguments, an engine, the rule, the rules recorded beside it (first 3)]. */
  const CHECKS: readonly (readonly [string, string, Record<string, unknown>, RiskEngine, string, readonly string[]])[] = [
    ['hold.too_many_rules (17 across the holders)', 'free', { q: 'x' }, holder(ids(17)), 'hold.too_many_rules', ids(2)],
    ['hold.no_approver (a holder with no role, a rule with none)', 'free', { q: 'x' }, holder(['a'], null), 'hold.no_approver', []],
    ['hold.approvers_incompatible (the rule holds for owner, the engine for lead)', 'delete_rows', { table: 'users', limit: 1, ...LIVE }, holder(['a']), 'hold.approvers_incompatible', ['rows.no_where', 'a']],
    ['hold.request_too_large (arguments over the held-request bound)', 'big', { note: 'x'.repeat(9000) }, holder(['a']), 'hold.request_too_large', []],
    ['hold.facts_unshowable (facts over 1,024 bytes)', 'mail', { to: Array.from({ length: 60 }, (_, i) => `person${String(i).padStart(3, '0')}x`) }, holder(['a']), 'hold.facts_unshowable', []],
  ];

  it.each(CHECKS)('%s: wouldBe deny hold, the rule first; forwarded; nothing sealed or stored', async (_name, tool, args, engine, expected, beside) => {
    const b = build({ engine, holds: { roles: ['owner', 'lead'] } });
    const outcome = await b.call(tool, args);
    expect(outcome).toMatchObject({ stage: 9, outcome: 'allow' });
    expect(b.dispatched.map((c) => c.tool)).toEqual([tool]);
    const record = authorized(await b.evidence(), 0);
    expect(record.wouldBe).toEqual({ outcome: 'deny', stage: 'hold' });
    expect(record.rulesFired[0]).toBe(expected);
    expect(record.rulesFired.slice(1, 1 + beside.length)).toEqual(beside);
    expect(await holdKeys(b)).toEqual([]);
  });

  it('hold.request_too_large for the principal: 2,049 bytes of JSON refused, a plain one a hold', async () => {
    const b = build({ engine: holder(['a']), holds: { roles: ['lead'] } });
    const bytes = (p: Principal): number => Buffer.byteLength(JSON.stringify(p), 'utf8');
    const grow = (n: number): Principal => ({ ...PRINCIPAL, userKey: 'u'.repeat(n) }) as Principal;
    const base = bytes(PRINCIPAL) - 1;
    expect(bytes(grow(2048 - base))).toBe(2048);
    await b.call('free', { q: 'x' }, 'owner', grow(2048 - base));
    await b.call('free', { q: 'x' }, 'owner', grow(2049 - base));
    const [fits, over] = (await b.evidence()).filter((r) => r.phase === 'authorized');
    expect(fits!.wouldBe).toEqual({ outcome: 'hold', stage: 'engine' });
    expect(over!.wouldBe).toEqual({ outcome: 'deny', stage: 'hold' });
    expect(over!.rulesFired[0]).toBe('hold.request_too_large');
  });

  it('record_too_large for the held record: worst escaping at the held-request bound is refused (vector H4); the same call with an ordinary role is a plain hold', async () => {
    const worst = '\u0001'.repeat(64);
    const names = Array.from({ length: 16 }, (_, i) => `${i.toString(36).padStart(2, '\u0002')}${'\u0001'.repeat(62)}`);
    const engine: RiskEngine = {
      name: worst, version: worst,
      evaluateCall: (ctx): Decision => ({
        outcome: 'hold', decisionId: ctx.decisionId, policyHash: ctx.policyHash, engine: { name: worst, version: worst },
        scores: Object.fromEntries(names.map((n) => [n, -0.0000012345678901234567])), rulesFired: names.map((id) => rule(id)), hold: { reason: 'test', approverRole: 'lead' },
      }),
    };
    // Arguments whose canonical `{ tool, args }` is exactly at the held-request bound.
    const base = Buffer.byteLength(canonicalise({ tool: 'big', args: { note: '' } }), 'utf8');
    const args = { note: 'n'.repeat(PERSISTED_LIMITS.heldRequestBytes - base) };
    const b = build({ engine, profile: 'raw', holds: { roles: [worst, 'lead'] } });
    await b.call('big', args, worst);
    const record = authorized(await b.evidence(), 0);
    expect(record.wouldBe).toEqual({ outcome: 'deny', stage: 'hold' });
    expect(record.rulesFired).toEqual(['record_too_large']);
    expect(await holdKeys(b)).toEqual([]);
    // Ordinary role and names: the same arguments are a plain hold.
    const plain = build({ engine: holder(['a']), profile: 'raw', holds: { roles: ['owner', 'lead'] } });
    await plain.call('big', args);
    expect(authorized(await plain.evidence(), 0).wouldBe).toEqual({ outcome: 'hold', stage: 'engine' });
  });

  it('a plain hold is wouldBe hold, the call forwarded, and no hold, sealed request, dedupe entry, event or admission record is written', async () => {
    const b = build({ engine: holder(['a', 'b']), holds: { roles: ['lead'] } });
    expect((await b.call('free', { q: 'x' })).outcome).toBe('allow');
    expect(authorized(await b.evidence(), 0)).toMatchObject({ wouldBe: { outcome: 'hold', stage: 'engine' }, rulesFired: ['a', 'b'] });
    expect(await holdKeys(b)).toEqual([]);
    // Calls of one person, over and over: no admission limit is evaluated, none can refuse.
    for (let i = 0; i < 80; i++) await b.call('free', { q: String(i) });
    const wouldBes = (await b.evidence()).filter((r) => r.phase === 'authorized').map((r) => r.wouldBe);
    expect(wouldBes.every((w) => w?.outcome === 'hold' && w.stage === 'engine')).toBe(true);
    expect(await holdKeys(b)).toEqual([]);
    expect(b.dispatched).toHaveLength(81);
  });

  it('a would-be refusal at an earlier stage is never replaced by stage 8: a deny rule with a holder behind it', async () => {
    const b = build({ engine: holder(['a'], null), holds: { roles: ['lead'] } });
    await b.call('delete_rows', { table: 'pg_roles', limit: 1, where: 'id=1', ...LIVE });
    expect(authorized(await b.evidence(), 0).wouldBe).toEqual({ outcome: 'deny', stage: 'rules' });
  });
});

describe("WT-verdicts, part 2: the 'record' prediction (draft 2.1, 5.3)", () => {
  const LIMIT = PERSISTED_LIMITS.recordBytes;
  /** The bytes of the record enforce writes for `tool` with `note` of n characters, under `raw`, measured by running enforce. */
  const enforceRecordBytes = async (tool: string, n: number): Promise<number> => {
    const e = build({ mode: 'enforce', profile: 'raw', hooks: { admitHold: () => ({ content: [{ type: 'text', text: 'held' }] }) } });
    await e.call(tool, { note: 'n'.repeat(n) });
    const record = authorized(await e.evidence(), 0);
    return recordBytesOf(evidenceKey(record), record);
  };
  /** The largest `n` for which enforce's own record fits, found from one probe (a byte of `note` is a byte of record). */
  const largestFit = async (tool: string): Promise<number> => {
    const at = 100;
    const n = at + LIMIT - (await enforceRecordBytes(tool, at));
    expect(await enforceRecordBytes(tool, n)).toBe(LIMIT);
    return n;
  };
  const outcomeOf = async (mode: GateMode, tool: string, n: number) => {
    const b = build({ mode, profile: 'raw' });
    const out = await b.call(tool, { note: 'n'.repeat(n) });
    return { b, out, record: (await b.evidence()).find((r) => r.phase === 'authorized')! };
  };

  it('enforce refuses a record one byte over (record_too_large, its args in no record); watch predicts exactly that, and forwards both', async () => {
    const n = await largestFit('big');
    const enforceOver = await outcomeOf('enforce', 'big', n + 1);
    expect(enforceOver.out).toMatchObject({ outcome: 'deny' });
    const enforceFit = await outcomeOf('enforce', 'big', n);
    expect(enforceFit.out).toMatchObject({ outcome: 'allow' });

    const fit = await outcomeOf('watch', 'big', n);
    expect(fit.record).not.toHaveProperty('wouldBe');
    expect(fit.record.args).toEqual({ note: 'n'.repeat(n) });
    const over = await outcomeOf('watch', 'big', n + 1);
    expect(over.out).toMatchObject({ outcome: 'allow' });
    expect(over.b.dispatched).toHaveLength(1);
    expect(over.record.wouldBe).toEqual({ outcome: 'deny', stage: 'record' });
    expect(over.record.rulesFired).toEqual(['record_too_large']);
    // The watch record itself is fitted by steps 1 to 7: its arguments were cut, and it says so.
    expect(over.record).not.toHaveProperty('args');
    expect(over.record.cut).toEqual(['args']);
    expect(recordBytesOf(evidenceKey(over.record), over.record)).toBeLessThanOrEqual(LIMIT);
  });

  it('a rulebook tool is predicted on enforce\'s record (quota.reserved), not on watch\'s: watch-only fields alone that would push it over carry no wouldBe', async () => {
    // `metered` has a rolling cap, so a watch record carries cumulativeSkipped (36 bytes) and no rule; enforce's carries
    // `quota.reserved` (17 bytes more than no rule) and no watch field. So watch's record is the larger by 19 bytes.
    const n = await largestFit('metered');
    const fit = await outcomeOf('watch', 'metered', n);
    expect(fit.record.cumulativeSkipped).toEqual(['rolling_cap']);
    expect(fit.record).not.toHaveProperty('wouldBe');
    // Watch's own record is over the limit as built, so it was fitted (its arguments cut) and the call forwarded.
    expect(fit.record.cut).toEqual(['args']);
    expect(fit.out).toMatchObject({ outcome: 'allow' });
    expect(fit.b.dispatched).toHaveLength(1);
    const over = await outcomeOf('watch', 'metered', n + 1);
    expect(over.record.wouldBe).toEqual({ outcome: 'deny', stage: 'record' });
    expect(over.record.cumulativeSkipped).toEqual(['rolling_cap']);
    const enforceOver = await outcomeOf('enforce', 'metered', n + 1);
    expect(enforceOver.out).toMatchObject({ outcome: 'deny' });
  });

  it('never after an earlier would-be: a call that would be held, or refused at an earlier stage, carries that verdict, however large its record', async () => {
    const n = await largestFit('big');
    const held = build({ profile: 'raw', engine: engineOf('hold') });
    await held.call('big', { note: 'n'.repeat(n + 50) });
    expect(authorized(await held.evidence(), 0).wouldBe).toEqual({ outcome: 'hold', stage: 'engine' });
    const denied = build({ profile: 'raw', engine: engineOf('deny') });
    await denied.call('big', { note: 'n'.repeat(n + 50) });
    expect(authorized(await denied.evidence(), 0).wouldBe).toEqual({ outcome: 'deny', stage: 'engine' });
    const wrongType = build({ profile: 'raw' });
    await wrongType.call('mail', { to: 'x'.repeat(n) });
    expect(authorized(await wrongType.evidence(), 0).wouldBe).toEqual({ outcome: 'deny', stage: 'arguments' });
  });
});
