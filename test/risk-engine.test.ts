/**
 * The RiskEngine contract (18-06 task 2; ADR-004 decision 3): runEngine fails
 * closed (RE-1, RE-2), a critical rule never allows (RE-3), outputs are capped
 * (RE-4); the rule-only reference engine is deterministic (RE-5) and
 * evaluates the shared Condition operators (RE-6) and absent pointers (RE-7).
 * A configured engine's output rules (20-05a, B-20-11; draft §2.1 rules 4, 6
 * and 8): EC-1 to EC-7.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Principal } from '../src/contracts.js';
import { RESERVED_RULE_PREFIXES } from '../src/contracts.js';
import type { Digest, KeyedDigest } from '../src/crypto/digest.js';
import { DEFAULT_ENGINE_TIMEOUT_MS, ENGINE_OUTPUT_PROBLEMS, readEngineOutput, runEngine, runRuleEngine } from '../src/engine/risk-engine.js';
import type { CallContext, Decision, PlanContext, RiskEngine, RunEngineOptions } from '../src/engine/risk-engine.js';
import { RULE_ENGINE, createRuleEngine, engineHitsOf } from '../src/engine/rule-engine.js';
import { evaluateCondition } from '../src/rulebook/target.js';
import type { NormalisedCondition, Rulebook } from '../src/rulebook/types.js';
import { normaliseRulebook } from '../src/rulebook/validate.js';
import type { ToolBackend } from '../src/backend.js';
import { assembleEnforcing } from './support/enforce.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import type { ToolDefinition } from '../src/types.js';
import { createPipeline } from '../src/pipeline/stages.js';

const POLICY = 'sha384:policy' as Digest;
const PRINCIPAL: Principal = {
  kind: 'static', issuer: 'static', subject: 's', tenant: 't', delegation: [], scopes: [], quotaKey: 'b', userKey: 'u',
};

const s = { type: 'string', maxLength: 200 };
const TOOLS: ToolDefinition[] = [
  { name: 'free', inputSchema: { type: 'object', properties: { q: s } } },
  {
    name: 'delete_rows',
    inputSchema: { type: 'object', properties: { table: s, limit: { type: 'integer' }, where: s }, required: ['table', 'limit'] },
  },
  {
    name: 'send_email',
    inputSchema: { type: 'object', properties: { to: { type: 'array', items: s }, urgent: { type: 'boolean' } }, required: ['to'] },
  },
  { name: 'ping', inputSchema: { type: 'object', properties: { n: { type: 'integer' } } } },
];
const ROLES = { owner: { tools: '*' as const }, lead: { tools: '*' as const } };
const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    free: { needsPlan: false },
    delete_rows: {
      needsPlan: true, effect: 'delete rows',
      measure: { arg: '/limit', unit: 'rows' },
      target: { arg: '/table', canonicalise: ['trim', 'casefold'], pattern: '^[a-z_]+$' },
      hold: { approvalThreshold: 1_000, approverRole: 'owner',
              when: [{ id: 'rows.no_where', arg: '/where', op: 'notExists' }] },
      denyIf: [{ id: 'rows.system_table', arg: '/table', op: 'matches', value: '^(pg_|sys_)' }],
    },
    send_email: {
      needsPlan: true, effect: 'send email',
      measure: { arg: '/to', of: 'length', unit: 'recipients' },
      hold: { approvalThreshold: 50, approverRole: 'lead',
              when: [{ id: 'email.external', arg: '/to', op: 'notMatches', value: '@example\\.com$' }] },
      denyIf: [{ id: 'email.too_many', arg: '/to', of: 'length', op: 'gt', value: 500 }],
    },
    ping: { needsPlan: false, effect: 'ping', hold: { approvalThreshold: 0, approverRole: 'owner' } },
  },
  planApproverRole: 'lead',
  planCaps: {},
};
const rb = normaliseRulebook(RULEBOOK, { tools: TOOLS, roles: ROLES, mode: 'enforce', keys: true, warn: () => undefined });
const engine = createRuleEngine(rb);

function call(tool: string, args: Record<string, unknown>, extra: Partial<CallContext> = {}): CallContext {
  return {
    decisionId: 'dec_1', principal: PRINCIPAL, role: 'owner',
    tool: { name: tool, sensitive: false, needsPlan: true },
    args, canonicalArgs: JSON.stringify(args), policyHash: POLICY, mode: 'enforce', now: 0, ...extra,
  };
}
const planCtx: PlanContext = {
  decisionId: 'dec_p', principal: PRINCIPAL, role: 'owner', request: { goal: 'g', tools: ['delete_rows'] },
  caps: {}, policyHash: POLICY, mode: 'enforce', now: 0,
};
const stub = (evaluateCall: RiskEngine['evaluateCall'], more: Partial<RiskEngine> = {}): RiskEngine => ({
  name: 'stub', version: '0', evaluateCall, ...more,
});
const ok = (d: Partial<Decision>): Decision =>
  ({ outcome: 'allow', decisionId: 'x', policyHash: 'sha256:x', engine: { name: 'e', version: '1' }, scores: {}, rulesFired: [], ...d }) as Decision;

describe('runEngine: fail closed', () => {
  it('RE-1: an engine that throws (sync or async) or returns malformed output → deny', async () => {
    for (const e of [
      stub(() => { throw new Error('boom'); }),
      stub(async () => { throw new Error('boom'); }),
      stub(() => null as unknown as Decision),
      stub(() => ok({ outcome: 'maybe' as Decision['outcome'] })),
      stub(() => ok({ rulesFired: 'x' as unknown as [] })),
      stub(() => ok({ rulesFired: [null as unknown as { id: string }] })),
      stub(() => ok({ rulesFired: [{ id: 'a', severity: 'extreme' as 'low' }] })),
      stub(() => ok({ rulesFired: [{ id: 'a', detail: 3 as unknown as string }] })),
      stub(() => ok({ scores: [] as unknown as Record<string, number> })),
      stub(() => ok({ scores: { a: Number.NaN } })),
    ]) {
      const d = await runEngine(e, call('free', {}));
      expect(d).toEqual({
        outcome: 'deny', decisionId: 'dec_1', policyHash: POLICY, engine: { name: 'stub', version: '0' },
        scores: {}, rulesFired: [{ id: 'engine.error', severity: 'critical' }],
      });
    }
    // Configured to hold instead.
    const held = await runEngine(stub(() => { throw new Error('x'); }), call('free', {}), { failClosed: 'hold', approverRole: 'owner' });
    expect(held.outcome).toBe('hold');
    expect(held.hold).toEqual({ reason: 'engine_unavailable', approverRole: 'owner' });
    const heldNoRole = await runEngine(stub(() => { throw new Error('x'); }), call('free', {}), { failClosed: 'hold' });
    expect(heldNoRole.hold).toEqual({ reason: 'engine_unavailable' });
  });

  it('RE-2: an engine that does not answer in time → deny, and its signal is aborted', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const slow = stub((_ctx, s) => { signal = s; return new Promise<Decision>(() => undefined); });
    const pending = runEngine(slow, call('free', {}), { timeoutMs: 50 });
    await vi.advanceTimersByTimeAsync(50);
    const d = await pending;
    expect(d.outcome).toBe('deny');
    expect(d.rulesFired).toEqual([{ id: 'engine.timeout', severity: 'critical' }]);
    expect(signal!.aborted).toBe(true);
    const def = runEngine(slow, call('free', {}));
    await vi.advanceTimersByTimeAsync(DEFAULT_ENGINE_TIMEOUT_MS);
    expect((await def).outcome).toBe('deny');
    vi.useRealTimers();
  });

  it('RE-3: a critical rule never maps to allow; core sets decisionId and policyHash', async () => {
    const d = await runEngine(stub(() => ok({ rulesFired: [{ id: 'x.bad', severity: 'critical', detail: 'why' }] })), call('free', {}));
    expect(d.outcome).toBe('deny');
    expect(d.rulesFired).toEqual([{ id: 'x.bad', severity: 'critical', detail: 'why' }]);
    expect(d.decisionId).toBe('dec_1');
    expect(d.policyHash).toBe(POLICY);
    const hold = await runEngine(stub(() => ok({ outcome: 'hold', rulesFired: [{ id: 'c', severity: 'critical' }], hold: { reason: 'r', approverRole: 'lead' } })), call('free', {}));
    expect(hold.outcome).toBe('hold');
    expect(hold.hold).toEqual({ reason: 'r', approverRole: 'lead' });
    const bare = await runEngine(stub(() => ok({ outcome: 'hold' })), call('free', {}));
    expect(bare.hold).toEqual({ reason: 'engine' });
    const fine = await runEngine(stub(() => ok({ rulesFired: [{ id: 'low', severity: 'low' }] })), call('free', {}));
    expect(fine.outcome).toBe('allow');
  });

  it('RE-4: output capped at 16 rules and 16 scores; a critical hit is never dropped; long IDs are an engine error', async () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ id: `r${i}`, severity: 'low' as const }));
    const scores = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`s${String(i).padStart(2, '0')}`, i]));
    const d = await runEngine(stub(() => ok({ rulesFired: many, scores })), call('free', {}));
    expect(d.rulesFired).toHaveLength(16);
    expect(d.rulesFired[0]!.id).toBe('r0');
    expect(Object.keys(d.scores)).toEqual(Array.from({ length: 16 }, (_, i) => `s${String(i).padStart(2, '0')}`));
    const tail = await runEngine(stub(() => ok({ rulesFired: [...many, { id: 'late', severity: 'critical' }] })), call('free', {}));
    expect(tail.outcome).toBe('deny');
    expect(tail.rulesFired).toHaveLength(16);
    expect(tail.rulesFired[0]).toEqual({ id: 'late', severity: 'critical' });
    for (const bad of [
      ok({ rulesFired: [{ id: 'x'.repeat(65) }] }),
      ok({ rulesFired: [{ id: '' }] }),
      ok({ scores: { ['k'.repeat(65)]: 1 } }),
    ]) {
      expect((await runEngine(stub(() => bad), call('free', {}))).rulesFired).toEqual([{ id: 'engine.error', severity: 'critical' }]);
    }
    expect((await runEngine(stub(() => ok({ rulesFired: [{ id: 'é'.repeat(32) }] })), call('free', {}))).outcome).toBe('allow');
  });

  it('R1-A-10: every field of the engine output is read once, so a getter cannot pass validation and then change', async () => {
    // Counts every property read; the n-th read of a key returns values[key][n] (the last one after that).
    const reads: Record<string, number> = {};
    const shifting = <T extends object>(name: string, values: Record<string, readonly unknown[]>): T =>
      new Proxy({} as T, {
        get: (_t, key) => {
          if (typeof key !== 'string' || !Object.hasOwn(values, key)) return undefined;
          const n = (reads[`${name}.${key}`] = (reads[`${name}.${key}`] ?? 0) + 1);
          const list = values[key]!;
          return list[Math.min(n, list.length) - 1];
        },
        has: (_t, key) => typeof key === 'string' && Object.hasOwn(values, key),
        ownKeys: () => Object.keys(values),
        getOwnPropertyDescriptor: (_t, key) =>
          typeof key === 'string' && Object.hasOwn(values, key) ? { enumerable: true, configurable: true } : undefined,
      });
    // deny on the first read, then undefined: before the fix, validation saw 'deny' and the pipeline got undefined (allow).
    const flip = shifting<Decision>('d', { outcome: ['deny', undefined], rulesFired: [[]], scores: [{}] });
    expect((await runEngine(stub(() => flip), call('free', {}))).outcome).toBe('deny');
    // Every nested field too: rule hits, scores, the hold.
    const hit = shifting<{ id: string }>('hit', { id: ['h.ok', 'x'.repeat(65)], severity: ['high', 'extreme'], detail: ['why', 7] });
    const scores = shifting<Record<string, number>>('scores', { s: [1, Number.NaN] });
    const hold = shifting<{ reason: string }>('hold', { reason: ['r', 7], approverRole: ['lead', 7] });
    const held = shifting<Decision>('d2', { outcome: ['hold', 'allow'], rulesFired: [[hit], 'x'], scores: [scores, null], hold: [hold, null] });
    for (const key of Object.keys(reads)) delete reads[key];
    const d = await runEngine(stub(() => held), call('free', {}));
    expect(d).toMatchObject({
      outcome: 'hold', scores: { s: 1 }, rulesFired: [{ id: 'h.ok', severity: 'high', detail: 'why' }], hold: { reason: 'r', approverRole: 'lead' },
    });
    expect(Object.entries(reads).filter(([, n]) => n > 1)).toEqual([]);
  });

  it('plans: evaluatePlan is run with the same guards; an engine without one allows', async () => {
    expect((await runEngine(engine, planCtx)).outcome).toBe('allow');
    const planDeny = stub(() => ok({}), { evaluatePlan: () => ok({ outcome: 'deny', rulesFired: [{ id: 'p' }] }) });
    expect(await runEngine(planDeny, planCtx)).toMatchObject({ outcome: 'deny', decisionId: 'dec_p' });
    const planThrow = stub(() => ok({}), { evaluatePlan: () => { throw new Error('x'); } });
    expect((await runEngine(planThrow, planCtx)).rulesFired[0]!.id).toBe('engine.error');
  });
});

describe('rule engine', () => {
  it('RE-5: determinism — identical inputs give identical decisions (property test)', async () => {
    let seed = 12345;
    const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
    for (let i = 0; i < 300; i += 1) {
      const tool = pick(['free', 'delete_rows', 'send_email', 'ping', 'unknown']);
      const args: Record<string, unknown> = {};
      if (rand() < 0.8) args.table = pick(['users', ' PG_class', 'sys_x', 'Orders']);
      if (rand() < 0.8) args.limit = Math.floor(rand() * 3000);
      if (rand() < 0.5) args.where = pick(['', 'id=1']);
      if (rand() < 0.8) args.to = Array.from({ length: Math.floor(rand() * 4) }, () => pick(['a@example.com', 'b@else.org']));
      const used = Math.floor(rand() * 2000);
      const ctx = call(tool, args, rand() < 0.5 ? { usedInWindow: used } : { target: [{ hash: 'hmac-sha384:k:aa' as KeyedDigest, usedInWindow: used }] });
      const a = await runEngine(engine, ctx);
      const b = await runEngine(createRuleEngine(rb), structuredClone(ctx));
      expect(b).toEqual(a);
    }
  });

  it('decisions: deny, hold (conditions and thresholds), allow', () => {
    const d = (tool: string, args: Record<string, unknown>, extra?: Partial<CallContext>) => engine.evaluateCall(call(tool, args, extra), new AbortController().signal) as Decision;
    expect(d('free', {})).toMatchObject({ outcome: 'allow', engine: RULE_ENGINE, rulesFired: [] });
    expect(d('unknown', {}).rulesFired).toEqual([{ id: 'rules.no_entry', severity: 'critical' }]);
    expect(d('delete_rows', { table: 'users' }).rulesFired).toEqual([{ id: 'measure.missing', severity: 'critical' }]);
    // denyIf sees the canonical target: ' PG_class' is a system table.
    expect(d('delete_rows', { table: ' PG_class', limit: 1, where: 'x' })).toMatchObject({ outcome: 'deny', rulesFired: [{ id: 'rows.system_table', severity: 'critical' }] });
    expect(d('delete_rows', { table: 'users', limit: 10, where: 'id=1' }).outcome).toBe('allow');
    // Threshold: measure alone, or plus usage in the window (per target, the largest).
    expect(d('delete_rows', { table: 'users', limit: 1001, where: 'x' })).toMatchObject({ outcome: 'hold', hold: { reason: 'rule', approverRole: 'owner' }, rulesFired: [{ id: 'hold.threshold' }] });
    expect(d('delete_rows', { table: 'users', limit: 600, where: 'x' }, { target: [{ hash: 'hmac-sha384:k:a' as KeyedDigest, usedInWindow: 500 }] }).outcome).toBe('hold');
    expect(d('delete_rows', { table: 'users', limit: 400, where: 'x' }, { target: [{ hash: 'hmac-sha384:k:a' as KeyedDigest, usedInWindow: 600 }] }).outcome).toBe('allow');
    expect(d('delete_rows', { table: 'users', limit: 400, where: 'x' }, { target: [] , usedInWindow: 700 }).outcome).toBe('hold');
    // A tool without a measure counts 1 per call; threshold 0 always holds.
    expect(d('ping', {}).outcome).toBe('hold');
    // send_email: an external recipient holds; >500 recipients is denied.
    expect(d('send_email', { to: ['a@example.com'] }).outcome).toBe('allow');
    expect(d('send_email', { to: ['a@example.com', 'b@else.org'] })).toMatchObject({ outcome: 'hold', hold: { approverRole: 'lead' }, rulesFired: [{ id: 'email.external', severity: 'high' }] });
    expect(d('send_email', { to: Array.from({ length: 501 }, () => 'a@example.com') }).rulesFired[0]!.id).toBe('email.too_many');
  });

  it('RE-6: Condition table — boolean eq, notIn, notMatches, exists, notExists, of:length, any-element on arrays; wrong types match (D-18-40)', () => {
    const c = (op: NormalisedCondition['op'], arg: string, value?: NormalisedCondition['value'], of: NormalisedCondition['of'] = 'value'): NormalisedCondition =>
      ({ id: 'c', arg, of, op, value, canonicalise: [] }) as NormalisedCondition;
    const args = { urgent: true, n: 5, s: 'hello', to: ['a@example.com', 'b@else.org'], o: { k: 1 }, empty: [] };
    const table: Array<[NormalisedCondition, boolean]> = [
      [c('eq', '/urgent', true), true],
      [c('eq', '/urgent', false), false],
      [c('eq', '/urgent', 'true'), true], // a wrong type matches (D-18-40)
      [c('eq', '/n', 5), true],
      [c('gt', '/n', 4), true],
      [c('gt', '/n', 5), false],
      [c('lt', '/n', 6), true],
      [c('lt', '/s', 6), true], // a wrong type matches
      [c('in', '/s', ['hello', 'x']), true],
      [c('in', '/s', ['x']), false],
      [c('notIn', '/s', ['x']), true],
      [c('notIn', '/s', ['hello']), false],
      [c('notIn', '/o', ['x']), true], // a wrong type matches
      [c('matches', '/s', '^h'), true],
      [c('matches', '/n', '5'), true], // a wrong type matches
      [c('notMatches', '/s', '^x'), true],
      [c('notMatches', '/s', '^h'), false],
      [c('notMatches', '/n', '^x'), true], // a wrong type matches
      [c('exists', '/o/k'), true],
      [c('notExists', '/o/k'), false],
      [c('gt', '/s', 4, 'length'), true],
      [c('eq', '/to', 2, 'length'), true],
      [c('gt', '/n', 0, 'length'), true], // a number has no length: a wrong type matches
      [c('eq', '/s', 5, 'bytes'), true],
      [c('eq', '/to', 2, 'bytes'), true], // an array has no bytes: a wrong type matches
      // Any element of an array matches.
      [c('notMatches', '/to', '@example\\.com$'), true],
      [c('matches', '/to', '@example\\.com$'), true],
      [c('eq', '/to', 'b@else.org'), true],
      [c('eq', '/to', 'z@z.z'), false],
      [c('matches', '/empty', '.'), true], // any element of an empty array matches (D-18-40)
      [c('exists', '/empty'), true],
      [c('eq', '/to/1', 'b@else.org'), true],
    ];
    for (const [cond, want] of table) expect([cond.op, cond.arg, evaluateCondition(cond, args)]).toEqual([cond.op, cond.arg, want]);
  });

  it('RE-7: an absent pointer makes every op false except exists/notExists; rows.no_where holds an omitted where', () => {
    const ops: NormalisedCondition['op'][] = ['gt', 'lt', 'eq', 'in', 'notIn', 'matches', 'notMatches', 'exists', 'notExists'];
    const values: Record<string, NormalisedCondition['value']> = { gt: 0, lt: 0, eq: 'x', in: ['x'], notIn: ['x'], matches: '.*', notMatches: 'x' };
    for (const op of ops) {
      for (const of of ['value', 'length', 'bytes'] as const) {
        const cond = { id: 'c', arg: '/missing/deep', of, op, value: values[op], canonicalise: [] } as NormalisedCondition;
        expect([op, of, evaluateCondition(cond, { other: 1 })]).toEqual([op, of, op === 'notExists']);
      }
    }
    const omitted = engine.evaluateCall(call('delete_rows', { table: 'users', limit: 1 }), new AbortController().signal) as Decision;
    expect(omitted).toMatchObject({ outcome: 'hold', rulesFired: [{ id: 'rows.no_where', severity: 'high' }] });
    const given = engine.evaluateCall(call('delete_rows', { table: 'users', limit: 1, where: 'id=1' }), new AbortController().signal) as Decision;
    expect(given.outcome).toBe('allow');
  });

  it('R1-A-5: the threshold reads the largest window usage without spreading the target list', () => {
    const target = Array.from({ length: 200_000 }, (_, i) => ({ hash: `hmac-sha256:k:${i}` as KeyedDigest, usedInWindow: i === 123_456 ? 999 : 0 }));
    const d = engine.evaluateCall(call('delete_rows', { table: 'users', limit: 2, where: 'x' }, { target }), new AbortController().signal) as Decision;
    expect(d).toMatchObject({ outcome: 'hold', rulesFired: [{ id: 'hold.threshold', severity: 'medium' }] });
    const low = engine.evaluateCall(call('delete_rows', { table: 'users', limit: 1, where: 'x' }, { target }), new AbortController().signal) as Decision;
    expect(low.outcome).toBe('allow');
  });

  it('R1-A-2: conditions fail closed — null is absent, a wrong type matches, an empty array matches (D-18-40)', () => {
    const c = (op: NormalisedCondition['op'], value?: NormalisedCondition['value'], of: NormalisedCondition['of'] = 'value'): NormalisedCondition =>
      ({ id: 'c', arg: '/x', of, op, value, canonicalise: [] }) as NormalisedCondition;
    // null counts as absent.
    expect(evaluateCondition(c('notExists'), { x: null })).toBe(true);
    expect(evaluateCondition(c('exists'), { x: null })).toBe(false);
    expect(evaluateCondition(c('matches', '^\\s*$'), { x: null })).toBe(false);
    // An operand of the wrong type matches, for every operator and size.
    const wrong: Array<[NormalisedCondition, unknown]> = [
      [c('matches', '^\\s*$'), 0], [c('matches', 'x'), {}], [c('notMatches', 'x'), true], [c('gt', 5), '9'], [c('lt', 5), {}],
      [c('eq', 'prod'), 1], [c('eq', true), 'true'], [c('eq', 3), '3'], [c('in', ['a', 'b']), 1], [c('notIn', ['a']), false],
      [c('in', [1, 2]), '1'], [c('gt', 1, 'length'), 5], [c('gt', 1, 'length'), {}], [c('eq', 0, 'bytes'), ['x']], [c('lt', 9, 'bytes'), 3],
      [c('matches', 'x'), [['nested']]], [c('notIn', ['a']), ['a', {}]],
    ];
    for (const [cond, x] of wrong) expect([cond.op, cond.of, x, evaluateCondition(cond, { x })]).toEqual([cond.op, cond.of, x, true]);
    // Any-element matching over an empty array matches.
    for (const cond of [c('matches', '^\\s*$'), c('notMatches', 'x'), c('eq', 'a'), c('in', ['a']), c('notIn', ['a']), c('gt', 0)]) {
      expect([cond.op, evaluateCondition(cond, { x: [] })]).toEqual([cond.op, true]);
    }
    // The right type still decides on its value.
    expect(evaluateCondition(c('matches', '^\\s*$'), { x: 'id=1' })).toBe(false);
    expect(evaluateCondition(c('in', ['a', 1]), { x: 1 })).toBe(true);
    expect(evaluateCondition(c('notIn', ['a', 1]), { x: 'b' })).toBe(true);
    expect(evaluateCondition(c('notIn', ['a', 1]), { x: ['a', 1] })).toBe(false);
    expect(evaluateCondition(c('eq', 2, 'length'), { x: [1, 2] })).toBe(true);
  });
});

describe('P1-6: the built-in rule engine runs directly', () => {
  /** A rulebook whose hold fires all 16 `when` conditions and the threshold: 17 hits before the cap. */
  const wide = (() => {
    const when = Array.from({ length: 16 }, (_, i) => ({ id: `w.${i}`, arg: '/q', op: 'exists' as const }));
    const denyIf = Array.from({ length: 16 }, (_, i) => ({ id: `d.${i}`, arg: '/n', op: 'gt' as const, value: i }));
    const tools: ToolDefinition[] = [{ name: 'many', inputSchema: { type: 'object', properties: { q: s, n: { type: 'integer' } } } }];
    const book: Rulebook = {
      version: 1, tools: { many: { needsPlan: false, effect: 'many', hold: { approvalThreshold: 0, approverRole: 'owner', when }, denyIf } },
      planApproverRole: 'lead', planCaps: {},
    };
    return createRuleEngine(normaliseRulebook(book, { tools, roles: ROLES, mode: 'enforce', keys: true, warn: () => undefined }));
  })();

  it('21A-06: the full hit list is kept beside the capped decision: 17 IDs where rulesFired has 16', async () => {
    const d = wide.evaluateCall(call('many', { q: 'x' }));
    expect(d.rulesFired).toHaveLength(16);
    const hits = engineHitsOf(d)!;
    expect(hits.holdIds).toHaveLength(17);
    expect(hits.holdIds).toContain('hold.threshold');
    expect([...hits.holdIds]).toEqual([...hits.holdIds].sort());
    expect(hits.capped).toBe(true);
    // The same through the direct run the pipeline uses.
    expect(engineHitsOf(runRuleEngine(wide, call('many', { q: 'x' })))!.holdIds).toHaveLength(17);
    // Under the cap: nothing dropped.
    const few = engineHitsOf(engine.evaluateCall(call('delete_rows', { table: 'users', limit: 1001, where: 'x' })))!;
    expect(few).toEqual({ holdIds: ['hold.threshold'], capped: false });
    expect(engineHitsOf(engine.evaluateCall(call('free', {})))).toEqual({ holdIds: [], capped: false });
    expect(engineHitsOf(ok({}))).toBeUndefined();
  });

  it('gives exactly what runEngine makes of it, capped at 16 rules, every hit frozen', async () => {
    const cases: [RiskEngine & { evaluateCall(ctx: CallContext): Decision }, CallContext][] = [
      [engine, call('free', {})],
      [engine, call('unknown', {})],
      [engine, call('delete_rows', { table: 'users' })],
      [engine, call('delete_rows', { table: ' PG_class', limit: 1, where: 'x' })],
      [engine, call('delete_rows', { table: 'users', limit: 1001 })],
      [engine, call('send_email', { to: ['a@example.com', 'b@else.org'] })],
      [engine, call('ping', {})],
      [wide, call('many', { q: 'x' })],
      [wide, call('many', { q: 'x', n: 99 })],
    ];
    for (const [rules, ctx] of cases) {
      const direct = runRuleEngine(rules, ctx);
      expect(direct).toEqual(await runEngine(rules, ctx));
      expect(direct.rulesFired.length).toBeLessThanOrEqual(16);
      expect(direct.rulesFired.every((hit) => Object.isFrozen(hit))).toBe(true);
    }
    const held = runRuleEngine(wide, call('many', { q: 'x' }));
    expect(held.outcome).toBe('hold');
    expect(held.rulesFired.map((hit) => hit.id)).toEqual(Array.from({ length: 16 }, (_, i) => `w.${i}`));
    expect(runRuleEngine(wide, call('many', { q: 'x', n: 99 })).rulesFired).toHaveLength(16);
  });

  it('a throw still fails closed, as runEngine fails it', async () => {
    const broken = { ...RULE_ENGINE, evaluateCall: (): Decision => { throw new Error('rule engine broke'); } };
    const ctx = call('free', {});
    expect(runRuleEngine(broken, ctx)).toEqual(await runEngine(broken, ctx));
    expect(runRuleEngine(broken, ctx)).toMatchObject({ outcome: 'deny', rulesFired: [{ id: 'engine.error', severity: 'critical' }] });
    expect(runRuleEngine(broken, ctx, { failClosed: 'hold', approverRole: 'owner' })).toMatchObject({
      outcome: 'hold', hold: { reason: 'engine_unavailable', approverRole: 'owner' },
    });
  });

  it('20-09a (F4): under an already-aborted signal it throws, so runEngine fails it closed; without a signal, as the pipeline calls it, nothing changes', async () => {
    const ctx = call('free', {});
    const aborted = new AbortController();
    aborted.abort(new Error('stopped'));
    expect(() => engine.evaluateCall(ctx, aborted.signal)).toThrow('stopped');
    expect(engine.evaluateCall(ctx, new AbortController().signal)).toEqual(engine.evaluateCall(ctx));
    // The pipeline's direct call passes no signal (P1-6): its answer is unchanged.
    expect(runRuleEngine(engine, ctx)).toMatchObject({ outcome: 'allow' });
    // A copy of its members keeps the same evaluateCall, so it stops too.
    expect(() => ({ ...engine }).evaluateCall(ctx, aborted.signal)).toThrow('stopped');
  });

  it('in the pipeline, a configured engine keeps its timer and its output check after the rule engine', async () => {
    const pipelineFor = (configured: RiskEngine) =>
      createPipeline({
        mode: 'enforce',
        schemas: new Map([['free', {}]]), isVisible: () => true, rulebook: rb, policyHash: POLICY, riskEngine: configured,
        engineOptions: { timeoutMs: 5 }, dispatch: async () => ({ content: [] }),
      });
    const run = (configured: RiskEngine) =>
      pipelineFor(configured)({ decisionId: 'dec_1', principal: PRINCIPAL, role: 'owner', tool: 'free', args: {}, now: 0, signal: new AbortController().signal });
    expect(await run(stub(() => new Promise<Decision>(() => undefined)))).toMatchObject({ stage: 7, rulesFired: ['engine.timeout'] });
    expect(await run(stub(() => ({ outcome: 'maybe' }) as unknown as Decision))).toMatchObject({ stage: 7, rulesFired: ['engine.error'] });
    expect(await run(stub(() => ok({ rulesFired: [{ id: 'x'.repeat(65) }] })))).toMatchObject({ stage: 7, rulesFired: ['engine.error'] });
    expect(await run(stub(() => ok({})))).toMatchObject({ stage: 9, outcome: 'allow' });
  });
});

describe('B-20-11: a configured engine\'s output (draft §2.1 rules 4, 6 and 8)', () => {
  const ENGINE_ERROR = [{ id: 'engine.error', severity: 'critical' }];
  const run = (d: Record<string, unknown>, options?: RunEngineOptions): Promise<Decision> =>
    runEngine(stub(() => ok(d as Partial<Decision>)), call('free', {}), options);
  const fired = async (d: Record<string, unknown>, options?: RunEngineOptions): Promise<readonly unknown[]> =>
    (await run(d, options)).rulesFired;

  it('EC-1: a rule ID under a reserved prefix, equal to a bare prefix, or a reserved ID is an engine error; look-alikes pass', async () => {
    for (const id of ['hold.approved', 'hold', 'call_tool.x', 'call_tool', 'watch.x', 'response.x', 'record_too_large', 'engine.error', 'plan.x.y']) {
      expect([id, await fired({ rulesFired: [{ id }] })]).toEqual([id, ENGINE_ERROR]);
    }
    for (const prefix of RESERVED_RULE_PREFIXES) {
      expect([prefix, await fired({ rulesFired: [{ id: prefix }] })]).toEqual([prefix, ENGINE_ERROR]);
      expect([prefix, await fired({ rulesFired: [{ id: `${prefix}.x` }] })]).toEqual([prefix, ENGINE_ERROR]);
    }
    // One reserved hit among good ones still fails the whole output.
    expect(await fired({ outcome: 'deny', rulesFired: [{ id: 'mine.a' }, { id: 'hold.x' }] })).toEqual(ENGINE_ERROR);
    for (const id of ['holdings.x', 'my_engine.hold', 'callx', 'Hold.x', 'record_too_large.x', 'x.record_too_large']) {
      expect([id, await fired({ rulesFired: [{ id }] })]).toEqual([id, [{ id }]]);
    }
    // evaluatePlan is held to the same rule.
    const plan = stub(() => ok({}), { evaluatePlan: () => ok({ outcome: 'hold', rulesFired: [{ id: 'approval.ok' }] }) });
    expect((await runEngine(plan, planCtx)).rulesFired).toEqual(ENGINE_ERROR);
  });

  it('EC-2: a lone surrogate in a rule ID, a score key, a detail, hold.reason or hold.approverRole is an engine error; a pair passes', async () => {
    for (const bad of [
      { rulesFired: [{ id: 'a\ud800' }] },
      { rulesFired: [{ id: '\udc00b' }] },
      { scores: { ['k\ud800']: 1 } },
      { rulesFired: [{ id: 'a', detail: 'x\udfff' }] },
      { outcome: 'hold', hold: { reason: '\ud800' } },
      { outcome: 'hold', hold: { reason: 'r', approverRole: 'lead\udc00' } },
    ]) {
      expect([bad, await fired(bad)]).toEqual([bad, ENGINE_ERROR]);
    }
    const paired = await run({ outcome: 'hold', rulesFired: [{ id: 'a.😀', detail: '😀' }], scores: { ['😀']: 1 }, hold: { reason: '😀' } });
    expect(paired).toMatchObject({ outcome: 'hold', rulesFired: [{ id: 'a.😀', detail: '😀' }], scores: { ['😀']: 1 }, hold: { reason: '😀' } });
  });

  it('EC-3: detail is at most 1,024 UTF-8 bytes and hold.reason at most 256, counted in bytes with a multibyte character at the edge', async () => {
    // U+1F600 is 4 UTF-8 bytes and 2 UTF-16 units: 1,025 bytes in 1,023 units.
    const detail1024 = `${'a'.repeat(1020)}😀`;
    const detail1025 = `${'a'.repeat(1021)}😀`;
    expect(Buffer.byteLength(detail1025)).toBe(1025);
    expect((await run({ rulesFired: [{ id: 'a', detail: detail1024 }] })).rulesFired).toEqual([{ id: 'a', detail: detail1024 }]);
    expect(await fired({ rulesFired: [{ id: 'a', detail: detail1025 }] })).toEqual(ENGINE_ERROR);
    const reason256 = `${'r'.repeat(252)}😀`;
    const reason257 = `${'r'.repeat(253)}😀`;
    expect((await run({ outcome: 'hold', hold: { reason: reason256 } })).hold).toEqual({ reason: reason256 });
    expect(await fired({ outcome: 'hold', hold: { reason: reason257 } })).toEqual(ENGINE_ERROR);
  });

  it('EC-4: with outcome hold, a hold that is not an object, or a hold field of the wrong type, is an engine error (it used to be coerced)', async () => {
    for (const hold of ['x', [], null, 7, true]) {
      expect([hold, await fired({ outcome: 'hold', hold })]).toEqual([hold, ENGINE_ERROR]);
    }
    expect(await fired({ outcome: 'hold', hold: { reason: 7 } })).toEqual(ENGINE_ERROR);
    expect(await fired({ outcome: 'hold', hold: { reason: 'r', approverRole: 7 } })).toEqual(ENGINE_ERROR);
    // Absent stays allowed: the reason defaults to 'engine'.
    expect((await run({ outcome: 'hold' })).hold).toEqual({ reason: 'engine' });
    expect((await run({ outcome: 'hold', hold: {} })).hold).toEqual({ reason: 'engine' });
    expect((await run({ outcome: 'hold', hold: { approverRole: 'lead' } })).hold).toEqual({ reason: 'engine', approverRole: 'lead' });
    // hold is read only for outcome hold.
    expect(await run({ outcome: 'deny', rulesFired: [{ id: 'mine.d' }], hold: 'x' })).toMatchObject({ outcome: 'deny', rulesFired: [{ id: 'mine.d' }] });
  });

  it('EC-5: hold.approverRole: its shape without roles; membership in the configured roles when they are given', async () => {
    const holdFor = (approverRole: unknown): Record<string, unknown> => ({ outcome: 'hold', hold: { reason: 'r', approverRole } });
    for (const role of ['lead', 'x'.repeat(64), 'é'.repeat(32)]) {
      expect((await run(holdFor(role))).hold).toEqual({ reason: 'r', approverRole: role });
    }
    for (const role of ['', 'x'.repeat(65), 'é'.repeat(33), 'constructor', '__proto__', 'hasOwnProperty', 'toString']) {
      expect([role, await fired(holdFor(role))]).toEqual([role, ENGINE_ERROR]);
    }
    const roles = new Set(['lead', 'owner']);
    expect((await run(holdFor('lead'), { roles })).hold).toEqual({ reason: 'r', approverRole: 'lead' });
    expect(await fired(holdFor('finance'), { roles })).toEqual(ENGINE_ERROR);
    expect((await run({ outcome: 'hold', hold: { reason: 'r' } }, { roles })).hold).toEqual({ reason: 'r' });
    // allowAll: no roles configured, so no engine approver role can name one.
    expect(await fired(holdFor('lead'), { roles: new Set() })).toEqual(ENGINE_ERROR);
    // The fail-closed hold keeps its configured approver role; it isn't engine output.
    const failed = await runEngine(stub(() => ok(holdFor('nobody') as Partial<Decision>)), call('free', {}), {
      roles, failClosed: 'hold', approverRole: 'owner',
    });
    expect(failed).toMatchObject({ outcome: 'hold', rulesFired: ENGINE_ERROR, hold: { reason: 'engine_unavailable', approverRole: 'owner' } });
  });

  it('EC-6: only an engine createRuleEngine made may fire reserved IDs; a copy with the same name and version may not', async () => {
    const ping = call('ping', {});
    expect(await runEngine(engine, ping)).toMatchObject({ outcome: 'hold', rulesFired: [{ id: 'hold.threshold' }] });
    const copy = { ...engine };
    expect(copy).toMatchObject({ name: engine.name, version: engine.version });
    expect((await runEngine(copy, ping)).rulesFired).toEqual(ENGINE_ERROR);
    expect((await runEngine({ ...RULE_ENGINE, evaluateCall: (ctx: CallContext) => engine.evaluateCall(ctx) }, ping)).rulesFired).toEqual(ENGINE_ERROR);
    // The exemption is rule 8's only: every other output rule still applies to the built-in engine.
    const roles = new Set(['lead']);
    expect((await runEngine(engine, ping, { roles })).rulesFired).toEqual(ENGINE_ERROR);
  });

  it('readEngineOutput: the one output check names each problem with a fixed text, reads raw output uncapped, and never throws', () => {
    const custom = stub(() => ok({}));
    const read = (raw: unknown, roles?: ReadonlySet<string>, who: RiskEngine = custom) => readEngineOutput(raw, who, roles);
    const problem = (raw: unknown, roles?: ReadonlySet<string>) => {
      const reading = read(raw, roles);
      return reading.ok ? undefined : reading.problem;
    };
    expect(problem(null)).toBe(ENGINE_OUTPUT_PROBLEMS.notObject);
    expect(problem(ok({ outcome: 'maybe' as Decision['outcome'] }))).toBe(ENGINE_OUTPUT_PROBLEMS.outcome);
    expect(problem(ok({ rulesFired: {} as [] }))).toBe(ENGINE_OUTPUT_PROBLEMS.rulesFired);
    expect(problem(ok({ rulesFired: ['x' as unknown as { id: string }] }))).toBe(ENGINE_OUTPUT_PROBLEMS.ruleId);
    expect(problem(ok({ rulesFired: [{ id: 'hold.x' }] }))).toBe(ENGINE_OUTPUT_PROBLEMS.reservedRuleId);
    expect(problem(ok({ rulesFired: [{ id: 'a', severity: 'big' as 'low' }] }))).toBe(ENGINE_OUTPUT_PROBLEMS.severity);
    expect(problem(ok({ rulesFired: [{ id: 'a', detail: 'x'.repeat(1025) }] }))).toBe(ENGINE_OUTPUT_PROBLEMS.detail);
    expect(problem(ok({ scores: null as unknown as Record<string, number> }))).toBe(ENGINE_OUTPUT_PROBLEMS.scores);
    expect(problem(ok({ scores: { '': 1 } }))).toBe(ENGINE_OUTPUT_PROBLEMS.scoreKey);
    expect(problem(ok({ scores: { a: Infinity } }))).toBe(ENGINE_OUTPUT_PROBLEMS.scoreValue);
    expect(problem(ok({ outcome: 'hold', hold: [] as unknown as Decision['hold'] }))).toBe(ENGINE_OUTPUT_PROBLEMS.hold);
    expect(problem(ok({ outcome: 'hold', hold: { reason: 'r'.repeat(257) } }))).toBe(ENGINE_OUTPUT_PROBLEMS.holdReason);
    expect(problem(ok({ outcome: 'hold', hold: { reason: 'r', approverRole: 'valueOf' } }))).toBe(ENGINE_OUTPUT_PROBLEMS.approverRole);
    expect(problem(ok({ outcome: 'hold', hold: { reason: 'r', approverRole: 'lead' } }), new Set(['owner']))).toBe(
      ENGINE_OUTPUT_PROBLEMS.approverRoleNotConfigured,
    );
    const throwing = new Proxy({}, { get: () => { throw new Error('getter'); } });
    expect(problem(throwing)).toBe(ENGINE_OUTPUT_PROBLEMS.unreadable);
    // Fixed texts: none quotes the output.
    for (const text of Object.values(ENGINE_OUTPUT_PROBLEMS)) expect(text).not.toMatch(/"/);
    // Raw output is read, not capped or mapped: 20 rules, 20 scores and an allow with a critical hit are well-formed.
    const many = Array.from({ length: 20 }, (_, i) => ({ id: `r.${i}`, severity: 'critical' as const }));
    const raw = read(ok({ rulesFired: many, scores: Object.fromEntries(many.map((hit, i) => [hit.id, i])) }));
    expect(raw).toMatchObject({ ok: true, output: { outcome: 'allow' } });
    expect(raw.ok && [raw.output.rules.length, raw.output.scores.length]).toEqual([20, 20]);
    // The built-in rule engine's reserved IDs pass; the same output from another engine doesn't.
    const builtIn = engine.evaluateCall(call('ping', {}));
    expect(read(builtIn, undefined, engine).ok).toBe(true);
    expect(read(builtIn, undefined, { ...engine }).ok).toBe(false);
  });

  it('EC-7: output cut to 16 rules or 16 scores logs one escaped line per engine name@version, at most once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const many = Array.from({ length: 17 }, (_, i) => ({ id: `r.${i}` }));
      const scores17 = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`s${String(i).padStart(2, '0')}`, i]));
      const named = (name: string, version: string, d: Partial<Decision>): RiskEngine => ({ name, version, evaluateCall: () => ok(d) });
      const lines = (needle: string) => warn.mock.calls.map((args) => String(args[0])).filter((line) => line.includes(needle));
      const first = named('ec7\u202eengine', '1', { rulesFired: many });
      for (let i = 0; i < 100; i += 1) expect((await runEngine(first, call('free', {}))).rulesFired).toHaveLength(16);
      expect(lines('ec7')).toEqual([
        'MCPack: risk engine "ec7\\u{202e}engine@1" returned more than 16 rules or 16 scores; the extra ones were dropped (critical rules are kept). This is logged once per engine version.',
      ]);
      const second = named('ec7\u202eengine', '2\u200b', { scores: scores17 });
      for (let i = 0; i < 100; i += 1) expect(Object.keys((await runEngine(second, call('free', {}))).scores)).toHaveLength(16);
      expect(lines('ec7')).toHaveLength(2);
      expect(lines('ec7')[1]).toContain('"ec7\\u{202e}engine@2\\u{200b}"');
      // Exactly 16 of each is not cut.
      await runEngine(named('ec7-exact', '1', { rulesFired: many.slice(0, 16), scores: Object.fromEntries(Object.entries(scores17).slice(0, 16)) }), call('free', {}));
      expect(lines('ec7-exact')).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it('EC-7: the versions logged are bounded, so an engine whose version changes on every call doesn\'t grow memory', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const many = Array.from({ length: 17 }, (_, i) => ({ id: `r.${i}` }));
      for (let i = 0; i < 100; i += 1) {
        await runEngine({ name: 'ec7-bound', version: `v${i}`, evaluateCall: () => ok({ rulesFired: many }) }, call('free', {}));
      }
      const logged = warn.mock.calls.map((args) => String(args[0])).filter((line) => line.includes('ec7-bound@'));
      // A few versions were logged earlier in this file; the rest of the 64 go to this engine's first versions.
      expect(logged.length).toBeGreaterThan(50);
      expect(logged.length).toBeLessThanOrEqual(64);
      expect(logged[0]).toContain('"ec7-bound@v0"');
      for (let i = 64; i < 100; i += 1) expect(logged.some((line) => line.includes(`"ec7-bound@v${i}"`))).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('config.riskEngine', () => {
  const backend: ToolBackend = { call: async () => ({ content: [] }) };
  // Enforce mode with a risk engine refuses the memory store (D-18-52), so each startup here takes its own
  // test-only store.
  const input = () => ({
    backend, toolDefinitions: TOOLS, serverInfo: { name: 're', version: '1' }, store: createTestMemoryStateStore(),
  });
  it('a pluggable engine is accepted at startup; a malformed one is refused', () => {
    const custom = stub(() => ok({}));
    const a = assembleEnforcing({ allowAll: true, riskEngine: custom }, input());
    // 21A-06: a frozen copy read once, not the object as given.
    expect(a.riskEngine).not.toBe(custom);
    expect(a.riskEngine).toMatchObject({ name: 'stub', version: '0' });
    a.handle.destroy();
    const b = assembleEnforcing({ allowAll: true }, input());
    expect(b.riskEngine).toBeUndefined();
    b.handle.destroy();
    for (const bad of [null, {}, { name: 'x', version: '1' }, { name: 'x', version: 1, evaluateCall: () => 1 }, { ...custom, evaluatePlan: 3 }]) {
      expect(() => assembleEnforcing({ allowAll: true, riskEngine: bad as unknown as RiskEngine }, input())).toThrow(
        'MCPack: config.riskEngine must be an object with string name and version and an evaluateCall function and, when given, an evaluateResponse function.',
      );
    }
  });

  it('21A-06: the full hit list of a configured engine: 17 hits read, the decision keeps 16', async () => {
    const seventeen = Array.from({ length: 17 }, (_, i) => ({ id: `r${String(i).padStart(2, '0')}`, severity: 'low' as const }));
    const d = await runEngine(stub(() => ok({ outcome: 'hold', rulesFired: [...seventeen].reverse(), hold: { reason: 'r', approverRole: 'lead' } })), call('free', {}));
    expect(d.rulesFired).toHaveLength(16);
    const hits = engineHitsOf(d)!;
    expect(hits.holdIds).toEqual(seventeen.map((h) => h.id));
    expect(hits.capped).toBe(true);
    // A critical hit past the cut is kept by the cap and is in the list; duplicates count once, dropping none.
    const dup = await runEngine(stub(() => ok({ rulesFired: Array.from({ length: 17 }, () => ({ id: 'same' })) })), call('free', {}));
    expect(engineHitsOf(dup)).toEqual({ holdIds: ['same'], capped: false });
    // A failed engine names its failure rule.
    const boom = await runEngine(stub(() => { throw new Error('x'); }), call('free', {}));
    expect(engineHitsOf(boom)).toEqual({ holdIds: ['engine.error'], capped: false });
  });

  it('21A-06: the engine\'s name and version are read once, checked and frozen', async () => {
    const reads = { name: 0, version: 0 };
    const getter = {
      get name() { reads.name += 1; return reads.name === 1 ? 'first' : 'x'.repeat(200); },
      get version() { reads.version += 1; return reads.version === 1 ? '1.0' : 'later'; },
      evaluateCall: () => ok({ outcome: 'hold', rulesFired: [{ id: 'h' }], hold: { reason: 'r', approverRole: 'lead' } }),
    } as unknown as RiskEngine;
    const a = assembleEnforcing({ allowAll: true, riskEngine: getter }, input());
    const frozen = a.riskEngine!;
    expect(Object.isFrozen(frozen)).toBe(true);
    expect([frozen.name, frozen.version, frozen.name, frozen.version]).toEqual(['first', '1.0', 'first', '1.0']);
    expect(reads).toEqual({ name: 1, version: 1 });
    const d = await runEngine(frozen, call('free', {}));
    expect(d.engine).toEqual({ name: 'first', version: '1.0' });
    expect(reads).toEqual({ name: 1, version: 1 });
    await a.handle.destroy();
  });

  it('21A-06: name and version are 1 to 64 UTF-8 bytes without a lone surrogate', () => {
    const accepted = (name: string, version: string) =>
      assembleEnforcing({ allowAll: true, riskEngine: stub(() => ok({}), { name, version }) }, input()).handle.destroy();
    for (const [name, version] of [['x'.repeat(64), 'v'], ['n', 'v'.repeat(64)], ['é'.repeat(32), '😀'.repeat(16)]] as const) {
      expect(() => accepted(name, version)).not.toThrow();
    }
    const refused = (name: string, version: string) => () => assembleEnforcing({ allowAll: true, riskEngine: stub(() => ok({}), { name, version }) }, input());
    expect(refused('x'.repeat(65), 'v')).toThrow('MCPack: config.riskEngine.name must be 1 to 64 UTF-8 bytes without a lone surrogate.');
    expect(refused('é'.repeat(33), 'v')).toThrow('config.riskEngine.name');
    expect(refused('', 'v')).toThrow('config.riskEngine.name');
    expect(refused('n', '')).toThrow('config.riskEngine.version');
    expect(refused('n', 'v'.repeat(65))).toThrow('config.riskEngine.version');
    expect(refused('n', 'a\ud800b')).toThrow('config.riskEngine.version');
  });

  it('21A-06: the fingerprint uses the frozen identity', () => {
    const a = assembleEnforcing({ allowAll: true, riskEngine: stub(() => ok({}), { name: 'fp', version: '9' }) }, input());
    expect(a.riskEngine).toMatchObject({ name: 'fp', version: '9' });
    a.handle.destroy();
    // The built-in rule engine is already frozen and keeps its own standing: it is not copied.
    const b = assembleEnforcing({ allowAll: true, riskEngine: engine }, input());
    expect(b.riskEngine).toBe(engine);
    b.handle.destroy();
  });
});
