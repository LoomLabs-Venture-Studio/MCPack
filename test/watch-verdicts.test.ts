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
import type { Principal } from '../src/contracts.js';
import type { Decision, RiskEngine } from '../src/engine/risk-engine.js';
import { callArgHash, createQuotas } from '../src/pipeline/reserve.js';
import { createPipeline } from '../src/pipeline/stages.js';
import type { PipelineHooks, PipelineOutcome, PlanLookup, StagedCall } from '../src/pipeline/stages.js';
import type { GateMode } from '../src/contracts.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import { createGateClock, createMemoryStateStore } from '../src/state/memory-store.js';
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
  },
  planApproverRole: 'lead',
  planCaps: {},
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
  call(tool: string, args: unknown, role?: string): Promise<PipelineOutcome>;
  readonly dispatched: StagedCall[];
  evidence(): Promise<CallerEvidenceRecord[]>;
  readonly alarm: { active: boolean };
}

function build(
  opts: { mode?: GateMode; engine?: RiskEngine; hooks?: PipelineHooks; rulebook?: boolean; journalRule?: () => string | undefined } = {},
): Built {
  const mode = opts.mode ?? 'watch';
  const now = Date.UTC(2026, 11, 16, 9);
  const memory = createMemoryStateStore({ clock: createGateClock({ wall: () => now }) });
  const rulebook = opts.rulebook === false ? undefined : RB;
  const quotas = createQuotas({ store: memory, contentKey: () => RING, rulebook, policyHash: HASH, now: () => now });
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
    call: (tool, args, role = 'owner') =>
      run({ decisionId: `dec_${String(n++).padStart(22, '0')}`, principal: PRINCIPAL, role, tool, args, signal: new AbortController().signal }),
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
