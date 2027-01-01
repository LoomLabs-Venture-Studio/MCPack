/**
 * The decision pipeline (18-07; ADR-003 §1, D-18-15, D-18-17, D-18-34,
 * D-18-37): determinism (PL-1), no engine evaluation after an earlier
 * refusal (PL-2), canonical forwarding (PL-3), the startup refusal of
 * reserved arguments (PL-4), a missing measure argument (PL-5), and the
 * always-on argument checks for a tool without a rulebook entry.
 */
import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { Server } from '@modelcontextprotocol/server';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { canonicalise } from '../src/canonical.js';
import type { StrictSchema } from '../src/canonical.js';
import type { Principal } from '../src/contracts.js';
import type { Decision, RiskEngine } from '../src/engine/risk-engine.js';
import { createMCPackServer } from '../src/build.js';
import { assertNoReservedArguments } from '../src/gate.js';
import { NO_PLANS, NO_RULEBOOK_POLICY_HASH, createPipeline, mergeScores, parseLoose } from '../src/pipeline/stages.js';
import type { PipelineHooks, PipelineOutcome, PlanLookup, StagedCall } from '../src/pipeline/stages.js';
import { CLOCK_UNAVAILABLE_TEXT, GENERIC_REFUSAL_TEXT, PLAN_HINT_TEXTS, PLAN_REQUIRED_TEXT } from '../src/pipeline/refusals.js';
import { MAX_TARGET_ELEMENTS } from '../src/rulebook/target.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import type { ToolDefinition } from '../src/types.js';
import { mcpack } from '../src/wrap.js';
import { quotaFixture, testRing } from './support/counting-upstream.js';
import { createQuotas } from '../src/pipeline/reserve.js';
import { createMemoryStateStore } from '../src/state/memory-store.js';
import type { QuotaFixture } from './support/counting-upstream.js';
import { testPrincipal } from './support/gate-harness.js';

const PRINCIPAL: Principal = Object.freeze({
  kind: 'static', issuer: 'static', subject: 's', tenant: 't', delegation: [], scopes: [], quotaKey: 'b', userKey: 'u',
}) as Principal;

const s = { type: 'string', maxLength: 200 };
const TOOLS: ToolDefinition[] = [
  { name: 'free', inputSchema: { type: 'object', properties: { q: s } } },
  {
    name: 'delete_rows',
    inputSchema: { type: 'object', properties: { table: s, limit: { type: 'integer' }, where: s }, required: ['table', 'limit'] },
  },
  { name: 'export_rows', inputSchema: { type: 'object', properties: { table: s, rows: { type: 'integer' } }, required: ['table'] } },
  { name: 'drop_db', inputSchema: { type: 'object', properties: { name: s } } },
  { name: 'hidden', inputSchema: { type: 'object', properties: {} } },
];
const ROLES = { owner: { tools: '*' as const }, lead: { tools: '*' as const }, viewer: { tools: '*' as const } };
const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    free: { needsPlan: false },
    hidden: { needsPlan: false },
    delete_rows: {
      needsPlan: true, effect: 'delete rows',
      measure: { arg: '/limit', unit: 'rows' },
      hold: { approvalThreshold: 1_000, approverRole: 'owner', when: [{ id: 'rows.no_where', arg: '/where', op: 'notExists' }] },
      denyIf: [{ id: 'rows.system_table', arg: '/table', op: 'matches', value: '^(pg_|sys_)' }],
    },
    export_rows: { needsPlan: false, effect: 'export', measure: { arg: '/rows', unit: 'rows' } },
    drop_db: { needsPlan: true, effect: 'drop', forbiddenFor: ['viewer'] },
  },
  planApproverRole: 'lead',
  planCaps: {},
};
const RB = normaliseRulebook(RULEBOOK, { tools: TOOLS, roles: ROLES, mode: 'enforce', keys: true, warn: () => undefined });
const HASH = policyHash(RB);
const SCHEMAS = new Map(TOOLS.map((t) => [t.name, t.inputSchema as StrictSchema]));
const PLAN_VIEW = Object.freeze({ id: 'p', tools: ['delete_rows', 'drop_db'], limits: {}, used: {}, targets: {}, expiresAt: 10 });

/** Handles: `pln_live` is usable; everything else is invalid. */
const PLANS: PlanLookup = {
  check: ({ handle }) =>
    handle === 'pln_live' ? { ok: true, plan: PLAN_VIEW } : { ok: false, hint: 'invalid', rule: 'plan.unknown' },
};

function counting(outcome: Decision['outcome']): RiskEngine & { calls: number } {
  const engine = {
    name: 'test', version: '1', calls: 0,
    evaluateCall(ctx: { decisionId: string; policyHash: Decision['policyHash'] }): Decision {
      engine.calls += 1;
      return {
        outcome, decisionId: ctx.decisionId, policyHash: ctx.policyHash, engine: { name: 'test', version: '1' },
        scores: {}, rulesFired: outcome === 'allow' ? [] : [{ id: `test.${outcome}` }],
      };
    },
  };
  return engine;
}

function build(opts: { engine?: RiskEngine; hooks?: PipelineHooks; rulebook?: boolean; plans?: PlanLookup } = {}) {
  const dispatched: StagedCall[] = [];
  const run = createPipeline({
    mode: 'enforce',
    schemas: SCHEMAS,
    isVisible: (tool) => tool !== 'hidden',
    rulebook: opts.rulebook === false ? undefined : RB,
    policyHash: opts.rulebook === false ? undefined : HASH,
    riskEngine: opts.engine,
    plans: opts.plans ?? PLANS,
    hooks: opts.hooks,
    dispatch: async (call): Promise<CallToolResult> => {
      dispatched.push(call);
      return { content: [{ type: 'text', text: `ran ${call.tool}: ${call.canonicalArgs}` }] };
    },
  });
  let n = 0;
  const call = (tool: string, args: unknown, role = 'owner'): Promise<PipelineOutcome> =>
    run({ decisionId: `dec_${String(n++).padStart(22, '0')}`, principal: PRINCIPAL, role, tool, args, now: 5, signal: new AbortController().signal });
  return { call, dispatched };
}

const textOf = (outcome: PipelineOutcome): string => (outcome.result.content[0] as { text: string }).text;
const DECISION = / \(decision dec_[A-Za-z0-9_-]{22}\)$/;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('the decision pipeline', () => {
  it('PL-1: the same principal, arguments, policy, engine, plan state and clock give the same outcome and rules fired', async () => {
    const next = mulberry32(0x18070001);
    const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!;
    const a = build({ engine: counting('allow') });
    const b = build({ engine: counting('allow') });
    const outcomes = new Set<string>();
    for (let i = 0; i < 600; i++) {
      const tool = pick(['free', 'delete_rows', 'export_rows', 'drop_db', 'hidden']);
      const args: Record<string, unknown> = {};
      if (next() < 0.8) args.table = pick(['users', 'pg_roles', 'sys_x', 'orders']);
      if (next() < 0.7) args.limit = pick([1, 999, 1_001, -3, 1.5, '7']);
      if (next() < 0.4) args.where = 'id=1';
      if (next() < 0.3) args.rows = pick([1, 50]);
      if (next() < 0.7) args.plan_handle = pick(['pln_live', 'pln_live', 'pln_live', 'pln_garbage', 7]);
      if (next() < 0.1) args.extra = true;
      const role = pick(['owner', 'viewer']);
      const [x, y] = [await a.call(tool, args, role), await b.call(tool, structuredClone(args), role)];
      expect({ ...y, result: textOf(y).replace(DECISION, '') }).toEqual({ ...x, result: textOf(x).replace(DECISION, '') });
      outcomes.add(`${x.stage}/${x.outcome}`);
    }
    // The generator reached every stage that can decide here.
    expect([...outcomes].sort()).toEqual(['2/deny', '4/deny', '5/deny', '6/deny', '7/deny', '8/hold', '9/allow']);
  });

  it('PL-2: after any earlier refusal the engine records zero evaluations', async () => {
    const engine = counting('allow');
    const { call, dispatched } = build({ engine });
    const cases: [string, unknown, string, number][] = [
      ['hidden', {}, 'owner', 2],
      ['delete_rows', { hold_id: 'hold_x', table: 'users', limit: 1 }, 'owner', 3],
      ['drop_db', { plan_handle: 'pln_live', name: 'x' }, 'viewer', 4],
      ['delete_rows', { table: 'users', limit: '1', plan_handle: 'pln_live' }, 'owner', 5],
      ['delete_rows', { table: 'users', plan_handle: 'pln_live' }, 'owner', 5],
      ['export_rows', { table: 'users' }, 'owner', 5],
      ['delete_rows', { table: 'users', limit: 1 }, 'owner', 6],
      ['delete_rows', { table: 'users', limit: 1, plan_handle: 'pln_other' }, 'owner', 6],
      ['delete_rows', { table: 'users', limit: 1, plan_handle: 42 }, 'owner', 6],
      ['delete_rows', { table: 'pg_roles', limit: 1, plan_handle: 'pln_live', where: 'x' }, 'owner', 7],
    ];
    for (const [tool, args, role, stage] of cases) {
      const outcome = await call(tool, args, role);
      expect(outcome.stage, tool).toBe(stage);
      expect(outcome.outcome).toBe('deny');
    }
    // A plan_handle that isn't a string, and (this lookup's answer) a handle with no plan.
    expect((await call('delete_rows', { table: 'users', limit: 1, plan_handle: 42 }, 'owner')).rulesFired).toEqual(['plan.handle_not_string']);
    expect((await call('delete_rows', { table: 'users', limit: 1, plan_handle: 'pln_other' }, 'owner')).rulesFired).toEqual(['plan.unknown']);
    expect(engine.calls).toBe(0);
    expect(dispatched).toEqual([]);
    // The rule engine's denyIf ran first at stage 7, so the configured engine never did; a passing call reaches it.
    expect((await call('delete_rows', { table: 'users', limit: 1, plan_handle: 'pln_live', where: 'x' })).stage).toBe(9);
    expect(engine.calls).toBe(1);
  });

  it('PL-3: the forwarded payload is the canonical form of the arguments without the reserved names, byte for byte', async () => {
    const { call, dispatched } = build({ engine: counting('allow') });
    const outcome = await call('delete_rows', { where: 'x', plan_handle: 'pln_live', limit: 3, table: 'users' });
    expect(outcome.stage).toBe(9);
    const sent = dispatched[0]!;
    expect(sent.canonicalArgs).toBe('{"limit":3,"table":"users","where":"x"}');
    expect(JSON.stringify(sent.args)).toBe(sent.canonicalArgs);
    expect(canonicalise(sent.args)).toBe(sent.canonicalArgs);
    expect(Object.isFrozen(sent.args)).toBe(true);
    expect(textOf(outcome)).toBe('ran delete_rows: {"limit":3,"table":"users","where":"x"}');
    // A tool without a plan: plan_handle and hold_id never reach it either.
    await call('free', { q: 'a', plan_handle: 'pln_live' });
    expect(dispatched[1]!.canonicalArgs).toBe('{"q":"a"}');
  });

  it('PL-5: a call missing its measure argument gets the generic refusal and nothing is reserved', async () => {
    const reserve = vi.fn(() => true);
    const { call, dispatched } = build({ hooks: { reserve } });
    const outcome = await call('export_rows', { table: 'users' });
    expect(outcome).toMatchObject({ stage: 5, outcome: 'deny', rulesFired: ['measure.missing'] });
    expect(textOf(outcome).replace(DECISION, '')).toBe(GENERIC_REFUSAL_TEXT);
    expect(reserve).not.toHaveBeenCalled();
    expect(dispatched).toEqual([]);
    // With the measure present, the reservation runs once and the call is dispatched.
    expect((await call('export_rows', { table: 'users', rows: 4 })).stage).toBe(9);
    expect(reserve).toHaveBeenCalledTimes(1);
    reserve.mockReturnValueOnce(false);
    expect(await call('export_rows', { table: 'users', rows: 4 })).toMatchObject({ stage: 9, outcome: 'deny', rulesFired: ['quota.reserve_failed'] });
  });

  it('PL-4: startup refuses plan_handle and hold_id in a build tool schema and in a wrapped tool schema', async () => {
    for (const name of ['plan_handle', 'hold_id']) {
      const message = `MCPack: tool "t" declares reserved argument "${name}"; rename it.`;
      await expect(
        createMCPackServer({
          name: 'x', version: '1', allowAll: true,
          tools: [{ name: 't', description: 't', inputSchema: { type: 'object', properties: { [name]: { type: 'string' } } }, handler: async () => 'ok' }],
        }),
      ).rejects.toThrow(message);

      const server = new Server({ name: 'w', version: '1' }, { capabilities: { tools: {} } });
      const tools = [{ name: 't', description: 't', inputSchema: { type: 'object', properties: { [name]: { type: 'string' } } } }];
      server.setRequestHandler('tools/list', async () => ({ tools: tools as never }));
      server.setRequestHandler('tools/call', async () => ({ content: [] }));
      await expect(mcpack(server, { allowAll: true })).rejects.toThrow(message);
    }
    // Not a declared property: fine (a description mentioning it, or a schema without properties).
    expect(() =>
      assertNoReservedArguments([
        { name: 'a', inputSchema: { type: 'object', description: 'plan_handle' } },
        { name: 'b', inputSchema: { type: 'object', properties: Object.create({ hold_id: {} }) as object } },
      ]),
    ).not.toThrow();
  });
});

describe('D-18-37: argument checks for a tool without a rulebook entry', () => {
  it('a loose schema accepts extra keys, while a prototype key at any depth is refused', async () => {
    const { call, dispatched } = build({ rulebook: false });
    expect((await call('free', { q: 'a', extra: { deep: [1] } })).stage).toBe(9);
    expect(dispatched[0]!.canonicalArgs).toBe('{"extra":{"deep":[1]},"q":"a"}');
    // required and types stay the tool's business without a rulebook entry.
    expect((await call('delete_rows', { limit: 'many' })).stage).toBe(9);
    for (const json of ['{"__proto__":{"x":1}}', '{"q":{"constructor":1}}', '{"q":[{"prototype":1}]}']) {
      const outcome = await call('free', JSON.parse(json));
      expect(outcome).toMatchObject({ stage: 5, rulesFired: ['args.forbidden_key'] });
    }
    expect(dispatched).toHaveLength(2);
  });

  it('a closed schema refuses unknown keys; own properties only; JSON values only', () => {
    const closed = { type: 'object', additionalProperties: false, properties: { a: { type: 'object', additionalProperties: false, properties: {} } } };
    expect(parseLoose(closed, { a: {} })).toMatchObject({ ok: true });
    expect(parseLoose(closed, { b: 1 })).toEqual({ ok: false, reason: 'unknown_key' });
    expect(parseLoose(closed, { a: { x: 1 } })).toEqual({ ok: false, reason: 'unknown_key' });
    expect(parseLoose(closed, { toString: 1 })).toEqual({ ok: false, reason: 'unknown_key' });
    expect(parseLoose({}, { d: new Date(0) })).toEqual({ ok: false, reason: 'wrong_type' });
    expect(parseLoose({}, { f: () => 1 })).toEqual({ ok: false, reason: 'wrong_type' });
    expect(parseLoose({}, { n: Number.NaN })).toEqual({ ok: false, reason: 'not_finite' });
    let deep: unknown = 1;
    for (let i = 0; i < 70; i++) deep = [deep];
    expect(parseLoose({}, { deep })).toEqual({ ok: false, reason: 'too_deep' });
    const ok = parseLoose({}, { a: [{ b: null }], c: true });
    expect(ok.ok && Object.getPrototypeOf(ok.args)).toBeNull();
    expect(() => parseLoose({}, { get boom(): never { throw new Error('getter'); } })).toThrow('getter');
  });

  it('without a rulebook the configured engine still runs, under the no-rulebook policy hash', async () => {
    const seen: string[] = [];
    const engine: RiskEngine = {
      name: 'e', version: '1',
      evaluateCall: (ctx) => {
        seen.push(ctx.policyHash);
        return { outcome: 'deny', decisionId: ctx.decisionId, policyHash: ctx.policyHash, engine: { name: 'e', version: '1' }, scores: {}, rulesFired: [] };
      },
    };
    const { call } = build({ rulebook: false, engine });
    expect(await call('free', {})).toMatchObject({ stage: 7, outcome: 'deny' });
    expect(seen).toEqual([NO_RULEBOOK_POLICY_HASH]);
  });

  it('D-19-05: with no rulebook the policy hash is sha384 of the canonical JSON null in lowercase hex, as every other policy hash (19-05)', () => {
    expect(NO_RULEBOOK_POLICY_HASH).toMatch(/^sha384:[0-9a-f]{96}$/);
    expect(NO_RULEBOOK_POLICY_HASH).toBe(policyHash(null));
    expect(NO_RULEBOOK_POLICY_HASH).toBe(`sha384:${createHash('sha384').update('null', 'utf8').digest('hex')}`);
    expect(NO_RULEBOOK_POLICY_HASH).toBe(
      'sha384:dbfcd0052a030664b0d73921cb85d3dc6b300f453095ecb454ae39bd92132db7844ad7a53069fe72e3b8e66d5a103aa3',
    );
  });

  it('defaults: no plans, a check-back and a hold both get the generic refusal; non-object arguments are refused', async () => {
    const { call } = build({ plans: NO_PLANS, engine: counting('hold') });
    const plain = (o: PipelineOutcome): string => textOf(o).replace(DECISION, '');
    expect(plain(await call('delete_rows', { table: 'u', limit: 1 }))).toBe(PLAN_REQUIRED_TEXT);
    expect(await call('delete_rows', { table: 'u', limit: 1, plan_handle: 'pln_live' })).toMatchObject({ stage: 6 });
    expect(plain(await call('free', { hold_id: 'h' }))).toBe(GENERIC_REFUSAL_TEXT);
    expect(await call('free', {})).toMatchObject({ stage: 8, outcome: 'hold', rulesFired: ['test.hold'] });
    expect(plain(await call('free', {}))).toBe(GENERIC_REFUSAL_TEXT);
    expect(await call('free', [1])).toMatchObject({ stage: 5, rulesFired: ['args.not_object'] });
    expect(await call('free', undefined)).toMatchObject({ stage: 8 });
    const checkBack = vi.fn(() => ({ content: [{ type: 'text' as const, text: 'status' }] }));
    const withHook = build({ hooks: { checkBack } });
    expect(textOf(await withHook.call('free', { hold_id: 'h' }))).toBe('status');
    expect(checkBack).toHaveBeenCalledWith(expect.objectContaining({ tool: 'free', holdId: 'h', role: 'owner' }));
  });
});

// ─── P1-5: a tool without a rule that needs nothing but its dispatch ──────────────

describe('P1-5: a tool without a rulebook entry, no engine and no operation ID goes straight to stage 9 and dispatch', () => {
  const spies = () => ({
    usage: vi.fn(async () => ({ ok: true as const, view: {}, snapshot: undefined, capsHaveRoom: true })),
    reserve: vi.fn(() => true as const),
    reconcile: vi.fn(async () => undefined),
  });

  it('one copy of the arguments as sent, keys in the order sent; canonical args still made; only stage 9\'s hook runs (its authorized record, board Q2 (a))', async () => {
    const hooks = spies();
    const { call, dispatched } = build({ rulebook: false, hooks });
    const sent = { q: 'a', extra: { z: [1, { y: -0, x: 2 }], a: null }, plan_handle: 'pln_x' };
    expect(await call('free', sent)).toMatchObject({ stage: 9, outcome: 'allow', rulesFired: [] });
    const staged = dispatched[0]!;
    expect(staged.argsAsSent).toBe(true);
    expect(JSON.stringify(staged.args)).toBe('{"q":"a","extra":{"z":[1,{"y":0,"x":2}],"a":null}}');
    expect(staged.canonicalArgs).toBe('{"extra":{"a":null,"z":[1,{"x":2,"y":0}]},"q":"a"}');
    expect(Object.isFrozen(staged.args)).toBe(false);
    expect(Object.getPrototypeOf(staged.args)).toBe(Object.prototype);
    expect(staged.args.extra).not.toBe(sent.extra);
    expect(staged).toMatchObject({ measure: 1, plan: undefined, operationId: staged.decisionId });
    expect(hooks.usage).not.toHaveBeenCalled();
    // 19-05: stage 9 commits the call's authorized record before dispatch, with the same staged call.
    expect(hooks.reserve).toHaveBeenCalledTimes(1);
    expect(hooks.reserve.mock.calls[0]).toEqual([staged]);
    expect(hooks.reconcile).not.toHaveBeenCalled();
    // The always-on checks still refuse at stage 5, and nothing is dispatched.
    expect(await call('free', { q: { constructor: 1 } })).toMatchObject({ stage: 5, rulesFired: ['args.forbidden_key'] });
    expect(await call('free', { q: [Number.NaN] })).toMatchObject({ stage: 5, rulesFired: ['args.not_finite'] });
    expect(dispatched).toHaveLength(1);
  });

  it('with an operation ID or an engine, the hooks and the engine see the frozen canonical arguments, as before', async () => {
    const hooks = spies();
    const seen: unknown[] = [];
    const engine: RiskEngine = {
      name: 'e', version: '1',
      evaluateCall: (ctx) => {
        seen.push([Object.keys(ctx.args), Object.isFrozen(ctx.args), ctx.canonicalArgs]);
        return { outcome: 'allow', decisionId: ctx.decisionId, policyHash: ctx.policyHash, engine: { name: 'e', version: '1' }, scores: {}, rulesFired: [] };
      },
    };
    const withEngine = build({ rulebook: false, engine, hooks });
    expect(await withEngine.call('free', { q: 'a', b: 1 })).toMatchObject({ stage: 9 });
    expect(seen).toEqual([[['b', 'q'], true, '{"b":1,"q":"a"}']]);
    expect(withEngine.dispatched[0]!.argsAsSent).toBeUndefined();
    expect(Object.keys(withEngine.dispatched[0]!.args)).toEqual(['b', 'q']);
    expect(hooks.reserve).toHaveBeenCalledTimes(1);

    // An operation ID: canonical arguments for the operation record, whatever the key order.
    const store = createMemoryStateStore();
    const ring = testRing();
    const quotas = createQuotas({ store, contentKey: () => ring, rulebook: undefined, policyHash: NO_RULEBOOK_POLICY_HASH });
    const ran: StagedCall[] = [];
    const run = createPipeline({
      mode: 'enforce',
      schemas: new Map([['free', {}]]), isVisible: () => true, hooks: quotas.hooks,
      dispatch: async (c) => (ran.push(c), { content: [{ type: 'text', text: `ran ${c.canonicalArgs}` }] }),
    });
    const input = { principal: PRINCIPAL, role: 'owner', tool: 'free', now: Date.now(), signal: new AbortController().signal, operationId: 'op-p15' };
    const first = await run({ ...input, decisionId: 'dec_p15first00000000000', args: { b: 1, a: 2 } });
    expect(first).toMatchObject({ stage: 9, outcome: 'allow' });
    expect(ran[0]!.argsAsSent).toBeUndefined();
    expect(ran[0]!.canonicalArgs).toBe('{"a":2,"b":1}');
    // The same operation with its keys in another order is the same call: the recorded outcome.
    const again = await run({ ...input, decisionId: 'dec_p15again00000000000', args: { a: 2, b: 1 } });
    expect(again.rulesFired).toEqual(['quota.reconciled']);
    expect(ran).toHaveLength(1);
    const records: string[] = [];
    for await (const [key] of store.scan('evidence/')) records.push(key);
    expect(records).toEqual(['evidence/dec_p15first00000000000/authorized', 'evidence/dec_p15first00000000000/completed']);
  });
});

// ─── Review round 1 (R1-A) ──────────────────────────────────────────────────────

const R1_SCHEMAS: Record<string, StrictSchema> = {
  credit: { type: 'object', properties: { account: { type: 'string' }, amount: { type: 'integer' } }, required: ['account', 'amount'] },
  refund: { type: 'object', properties: { inv: { type: 'string' }, amount: { type: 'number' } }, required: ['inv', 'amount'] },
  delete_rows: {
    type: 'object',
    properties: { table: { type: 'string' }, limit: { type: 'integer', minimum: 0 }, where: { anyOf: [{ type: 'string' }, { type: 'null' }] } as StrictSchema },
    required: ['table', 'limit'],
  },
};
const R1_RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    credit: {
      needsPlan: false, effect: 'credit', measure: { arg: '/amount', unit: 'cents' },
      target: { arg: '/account', canonicalise: [], pattern: '^acct_[a-z0-9]{1,32}$' },
      hold: { approvalThreshold: 50_000, approverRole: 'lead' },
    },
    refund: { needsPlan: true, effect: 'refund', measure: { arg: '/amount', unit: 'cents' } },
    delete_rows: {
      needsPlan: true, effect: 'delete rows', measure: { arg: '/limit', unit: 'rows' },
      hold: {
        approvalThreshold: 1000, approverRole: 'lead',
        when: [{ id: 'rows.no_where', arg: '/where', op: 'notExists' }, { id: 'rows.empty_where', arg: '/where', op: 'matches', value: '^\\s*$' }],
      },
      denyIf: [{ id: 'rows.system_table', arg: '/table', op: 'matches', value: '^(pg_|sys_)' }],
    },
  },
  planApproverRole: 'lead',
  planCaps: { '*': { tools: { refund: { calls: 10, measure: 100 }, delete_rows: { calls: 10, measure: 437 } }, maxExpiresInSeconds: 3600 } },
};
const PERSON = testPrincipal({ subject: 'person-a', clientId: 'oauth-a1' });
const r1 = (): QuotaFixture => quotaFixture({ schemas: R1_SCHEMAS, rulebook: R1_RULEBOOK });

/** A tool whose target is every element of an array (review PoCs for M4 and B-L1). */
const EACH_SCHEMAS: Record<string, StrictSchema> = {
  send: { type: 'object', properties: { to: { type: 'array', items: { type: 'string' } } }, required: ['to'] },
};
const EACH_RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    send: {
      needsPlan: true, effect: 'send', measure: { arg: '/to', of: 'length', unit: 'recipients' },
      target: { arg: '/to', each: true, canonicalise: [], pattern: '^[a-z]+$' },
    },
  },
  planApproverRole: 'lead',
  planCaps: { '*': { tools: { send: { calls: 10, measure: 1_000 } }, maxExpiresInSeconds: 3600 } },
};

describe('review round 1 (R1-A): stages', () => {
  it('R1-A-1: a negative, fractional or unsafe measure is refused at stage 5, so it cannot lower plan usage (review PoC)', async () => {
    const f = r1();
    const plan = await f.declare(PERSON, { goal: 'g', tools: ['refund'], limits: { refund: { max_calls: 10, max_measure: 100 } } });
    const h = plan.plan_handle as string;
    expect((await f.call(PERSON, 'refund', { inv: 'a', amount: 100, plan_handle: h })).outcome).toBe('allow');
    f.upstream.failNext(1);
    for (const amount of [-10_000, -1, 1.5, -0.5]) {
      const r = await f.call(PERSON, 'refund', { inv: 'a', amount, plan_handle: h });
      expect(r, String(amount)).toMatchObject({ stage: 5, outcome: 'deny', rulesFired: ['measure.invalid'] });
      expect(textOf(r).replace(DECISION, '')).toBe(GENERIC_REFUSAL_TEXT);
    }
    // The plan's usage is still 100 of 100: 10,000 more is over the limit.
    expect(await f.call(PERSON, 'refund', { inv: 'a', amount: 10_000, plan_handle: h })).toMatchObject({ stage: 6, rulesFired: ['plan.over_limits'] });
    expect(f.upstream.effects).toHaveLength(1);
  });

  it('R1-A-1: a negative measure cannot zero the cumulative window behind an approval threshold (review PoC)', async () => {
    const f = r1();
    expect((await f.call(PERSON, 'credit', { account: 'acct_x', amount: 40_000 })).outcome).toBe('allow');
    f.upstream.failNext(1);
    expect(await f.call(PERSON, 'credit', { account: 'acct_x', amount: -1_000_000 })).toMatchObject({ stage: 5, rulesFired: ['measure.invalid'] });
    expect(await f.call(PERSON, 'credit', { account: 'acct_x', amount: 40_000 })).toMatchObject({ stage: 8, outcome: 'hold', rulesFired: ['hold.threshold'] });
    expect(f.holds[0]!.call.measure + f.holds[0]!.call.usage!.target![0]!.usedInWindow).toBe(80_000);
    // Zero is a measure like any other.
    expect((await f.call(PERSON, 'credit', { account: 'acct_y', amount: 0 })).outcome).toBe('allow');
  });

  it('R1-A-2: where null, [], 0 or {} no longer runs a delete without approval (review PoC, D-18-40)', async () => {
    const f = r1();
    const plan = await f.declare(PERSON, { goal: 'g', tools: ['delete_rows'] });
    const handle = plan.plan_handle as string;
    for (const where of [undefined, '', '  ', null, [], 0, {}]) {
      const args: Record<string, unknown> = { table: 'users', limit: 5, plan_handle: handle };
      if (where !== undefined) args.where = where;
      const r = await f.call(PERSON, 'delete_rows', args);
      expect([JSON.stringify(where), r.outcome]).not.toEqual([JSON.stringify(where), 'allow']);
    }
    expect(f.upstream.effects).toEqual([]);
    expect((await f.call(PERSON, 'delete_rows', { table: 'users', limit: 5, where: 'id=1', plan_handle: handle })).outcome).toBe('allow');
  });

  it('R1-A-6: a denyIf regex never runs on a string over 4 KiB: the condition matches and the call is refused', async () => {
    const f = r1();
    const handle = (await f.declare(PERSON, { goal: 'g', tools: ['delete_rows'] })).plan_handle as string;
    const long = await f.call(PERSON, 'delete_rows', { table: 'u'.repeat(4097), limit: 5, where: 'id=1', plan_handle: handle });
    expect(long).toMatchObject({ stage: 7, outcome: 'deny', rulesFired: ['rows.system_table'] });
    // The hold's '^\\s*$' on 40,000 spaces: held, not run.
    const spaces = await f.call(PERSON, 'delete_rows', { table: 'users', limit: 5, where: `${' '.repeat(40_000)}x`, plan_handle: handle });
    expect(spaces).toMatchObject({ stage: 8, outcome: 'hold', rulesFired: ['rows.empty_where'] });
    expect(f.upstream.effects).toEqual([]);
  });

  it('R1-A-5: an each target of more than MAX_TARGET_ELEMENTS elements is refused at stage 5, before any plan check or usage read (review PoC)', async () => {
    const f = quotaFixture({ schemas: EACH_SCHEMAS, rulebook: EACH_RULEBOOK });
    // The review's call: 200,000 unique elements and no plan took ~1.3 s of event-loop time before PLAN_REQUIRED.
    const huge = Array.from({ length: 200_000 }, (_, i) => i.toString(26).replace(/[0-9]/g, (d) => 'qrstuvwxyz'[Number(d)]!));
    expect(await f.call(PERSON, 'send', { to: huge })).toMatchObject({ stage: 5, outcome: 'deny', rulesFired: ['target.too_many'] });
    const handle = (await f.declare(PERSON, { goal: 'g', tools: ['send'] })).plan_handle as string;
    const names = (n: number): string[] => Array.from({ length: n }, (_, i) => 'a'.repeat(1 + (i % 7)) + String.fromCharCode(97 + Math.floor(i / 7) % 26).repeat(1 + Math.floor(i / 182)));
    expect(await f.call(PERSON, 'send', { to: names(MAX_TARGET_ELEMENTS + 1), plan_handle: handle })).toMatchObject({ stage: 5, rulesFired: ['target.too_many'] });
    expect(await f.call(PERSON, 'send', { to: names(MAX_TARGET_ELEMENTS), plan_handle: handle })).toMatchObject({ stage: 9, outcome: 'allow' });
    expect(f.upstream.effects).toHaveLength(1);
  });

  it('R1-A-5: usage is read only after the plan check passes; a target pattern is still refused at stage 5', async () => {
    const usage = vi.fn(async () => ({ ok: true as const, view: {}, snapshot: undefined, capsHaveRoom: true }));
    const { call } = build({ hooks: { usage } });
    expect(await call('delete_rows', { table: 'users', limit: 1 })).toMatchObject({ stage: 6, rulesFired: ['plan.required'] });
    expect(await call('delete_rows', { table: 'users', limit: 1, plan_handle: 'pln_other' })).toMatchObject({ stage: 6 });
    expect(usage).not.toHaveBeenCalled();
    expect(await call('delete_rows', { table: 'users', limit: 1, where: 'x', plan_handle: 'pln_live' })).toMatchObject({ stage: 9 });
    expect(usage).toHaveBeenCalledTimes(1);
    // A usage hook that refuses a target still answers with the generic refusal.
    const refusing = build({ hooks: { usage: async () => ({ ok: false as const, rule: 'target.pattern' }) } });
    expect(await refusing.call('delete_rows', { table: 'users', limit: 1, where: 'x', plan_handle: 'pln_live' })).toMatchObject({
      stage: 5, outcome: 'deny', rulesFired: ['target.pattern'],
    });
    // With the real quotas, a target outside its pattern is refused at stage 5 without a plan.
    const f = quotaFixture({ schemas: EACH_SCHEMAS, rulebook: EACH_RULEBOOK });
    expect(await f.call(PERSON, 'send', { to: ['Ops'] })).toMatchObject({ stage: 5, rulesFired: ['target.pattern'] });
  });

  it('R1-A-7: a failed plan check carrying generic: true gets the generic refusal, not its hint (D-18-41 contract with R1-B-2)', async () => {
    const hint = (generic: boolean): PlanLookup => ({
      check: () => ({ ok: false, hint: 'over_limits', rule: 'plan.over_limits', ...(generic ? { generic: true as const } : {}) }),
    });
    const capDerived = await build({ plans: hint(true) }).call('delete_rows', { table: 'u', limit: 1, where: 'x', plan_handle: 'p' });
    expect(capDerived).toMatchObject({ stage: 6, outcome: 'deny', rulesFired: ['plan.over_limits'] });
    expect(textOf(capDerived).replace(DECISION, '')).toBe(GENERIC_REFUSAL_TEXT);
    // A limit the agent asked for keeps its hint.
    const requested = await build({ plans: hint(false) }).call('delete_rows', { table: 'u', limit: 1, where: 'x', plan_handle: 'p' });
    expect(textOf(requested).replace(DECISION, '')).toBe(PLAN_HINT_TEXTS.over_limits);
  });

  it('R1-A-9: a role that inherits a forbidden role is refused at stage 4', async () => {
    const roles = { ...ROLES, 'viewer-plus': { inherits: ['viewer'], tools: '*' as const }, 'viewer-max': { inherits: ['viewer-plus'], tools: [] } };
    const rulebook = normaliseRulebook(RULEBOOK, { tools: TOOLS, roles, mode: 'enforce', keys: true, warn: () => undefined });
    const run = createPipeline({
      mode: 'enforce',
      schemas: SCHEMAS, isVisible: () => true, rulebook, policyHash: policyHash(rulebook), plans: PLANS,
      dispatch: async (): Promise<CallToolResult> => ({ content: [] }),
    });
    const as = (role: string) =>
      run({ decisionId: 'dec_0000000000000000000000', principal: PRINCIPAL, role, tool: 'drop_db', args: { name: 'x', plan_handle: 'pln_live' }, now: 5, signal: new AbortController().signal });
    for (const role of ['viewer', 'viewer-plus', 'viewer-max']) expect([role, (await as(role)).stage]).toEqual([role, 4]);
    expect((await as('owner')).stage).toBe(9);
  });

  it('R1-A-14: with the gate clock in its config, every stage takes the time from it, not from the caller', async () => {
    const seen: [string, number][] = [];
    const plans: PlanLookup = { check: (q) => (seen.push(['plan', q.now]), { ok: true, plan: PLAN_VIEW }) };
    const engine: RiskEngine = {
      name: 'clock', version: '1',
      evaluateCall: (ctx) => (seen.push(['engine', ctx.now]), { outcome: 'allow', decisionId: ctx.decisionId, policyHash: ctx.policyHash, engine: { name: 'clock', version: '1' }, scores: {}, rulesFired: [] }),
    };
    const hooks: PipelineHooks = {
      usage: async (c) => (seen.push(['usage', c.now]), { ok: true, view: {}, snapshot: undefined, capsHaveRoom: true }),
      reserve: (c) => (seen.push(['reserve', c.now]), true),
    };
    let gateTime = 1_000;
    const config = { mode: 'enforce' as const, schemas: SCHEMAS, isVisible: () => true, rulebook: RB, policyHash: HASH, plans, hooks, riskEngine: engine, dispatch: async (c: StagedCall): Promise<CallToolResult> => (seen.push(['dispatch', c.now]), { content: [] }) };
    const run = createPipeline({ ...config, now: () => gateTime });
    const input = { decisionId: 'dec_0000000000000000000000', principal: PRINCIPAL, role: 'owner', tool: 'delete_rows', args: { table: 'u', limit: 1, where: 'x', plan_handle: 'pln_live' }, signal: new AbortController().signal };
    // The wall time a caller passes is ignored when the gate clock is configured.
    expect((await run({ ...input, now: 5 })).stage).toBe(9);
    gateTime = 2_000;
    expect((await run(input)).stage).toBe(9);
    expect(seen).toEqual([
      ['plan', 1_000], ['usage', 1_000], ['engine', 1_000], ['reserve', 1_000], ['dispatch', 1_000],
      ['plan', 2_000], ['usage', 2_000], ['engine', 2_000], ['reserve', 2_000], ['dispatch', 2_000],
    ]);
    // Without a clock in the config the input's time is used (tests); with neither, the call fails closed.
    seen.length = 0;
    expect((await createPipeline(config)({ ...input, now: 7 })).stage).toBe(9);
    expect(seen.every(([, t]) => t === 7)).toBe(true);
    await expect(createPipeline(config)(input)).rejects.toThrow('MCPack: the decision pipeline has no clock');
  });

  it('R1-A-7: a rolling-cap refusal is always the generic refusal, so probes with different measures cannot bracket the cap (D-18-41)', async () => {
    const rows: StrictSchema = { type: 'object', properties: { rows: { type: 'integer', minimum: 0 } }, required: ['rows'] };
    const f = quotaFixture({
      schemas: { export_rows: rows },
      rulebook: {
        version: 1,
        tools: { export_rows: { needsPlan: true, effect: 'export', measure: { arg: '/rows', unit: 'rows' } } },
        planApproverRole: 'lead',
        planCaps: { '*': { tools: { export_rows: { calls: 50, measure: 10_000 } }, maxExpiresInSeconds: 3600 } },
        rollingCaps: [{ id: 'rows.daily', tools: ['export_rows'], windowSeconds: 86_400, measure: 100 }],
      },
    });
    const handle = (await f.declare(PERSON, { goal: 'g', tools: ['export_rows'], limits: { export_rows: { max_calls: 50, max_measure: 1000 } } })).plan_handle as string;
    expect((await f.call(PERSON, 'export_rows', { rows: 80, plan_handle: handle })).outcome).toBe('allow');
    // The plan has room (920 more); the person's rolling cap (100 a day) has 20.
    for (const rows of [900, 30, 21]) {
      const r = await f.call(PERSON, 'export_rows', { rows, plan_handle: handle });
      expect([rows, r.stage, r.rulesFired, textOf(r).replace(DECISION, '')]).toEqual([rows, 6, ['quota.rolling_cap'], GENERIC_REFUSAL_TEXT]);
    }
    expect((await f.call(PERSON, 'export_rows', { rows: 20, plan_handle: handle })).outcome).toBe('allow');
  });

  it('R1-A-13: an empty each-target array is refused at stage 5, so it cannot pass a plan that names targets (review B PoC)', async () => {
    const f = quotaFixture({ schemas: EACH_SCHEMAS, rulebook: EACH_RULEBOOK });
    const handle = (await f.declare(PERSON, { goal: 'g', tools: ['send'], targets: { send: ['ops'] } })).plan_handle as string;
    const empty = await f.call(PERSON, 'send', { to: [], plan_handle: handle });
    expect(empty).toMatchObject({ stage: 5, outcome: 'deny', rulesFired: ['target.empty'] });
    expect(textOf(empty).replace(DECISION, '')).toBe(GENERIC_REFUSAL_TEXT);
    expect(f.upstream.effects).toEqual([]);
    expect((await f.call(PERSON, 'send', { to: ['ops'], plan_handle: handle })).outcome).toBe('allow');
  });

  it('R1-A-3: a target sent in another spelling is refused by default; with onVariant forward the tool gets the canonical value (review M2)', async () => {
    const account = { type: 'object', properties: { account: { type: 'string' }, note: { type: 'string' } }, required: ['account'] } as StrictSchema;
    const target = { arg: '/account', canonicalise: ['trim', 'casefold'], pattern: '^acct_[a-z0-9]{8,32}$' } as const;
    const f = quotaFixture({
      schemas: { charge: account, charge_fwd: account },
      rulebook: {
        version: 1,
        tools: {
          charge: { needsPlan: true, effect: 'charge', target: { ...target, canonicalise: [...target.canonicalise] } },
          charge_fwd: { needsPlan: true, effect: 'charge', target: { ...target, canonicalise: [...target.canonicalise], onVariant: 'forward' } },
        },
        planApproverRole: 'lead',
        planCaps: { '*': { tools: { charge: { calls: 10 }, charge_fwd: { calls: 10 } }, maxExpiresInSeconds: 3600 } },
      },
    });
    const plan = await f.declare(PERSON, { goal: 'g', tools: ['charge', 'charge_fwd'], targets: { charge: ['acct_abcdefgh'], charge_fwd: ['acct_abcdefgh'] } });
    const handle = plan.plan_handle as string;
    // Before the fix, ACCT_ABCDEFGH passed the plan check and the tool acted on a different (case-sensitive) ID.
    for (const account of ['ACCT_ABCDEFGH', ' acct_abcdefgh', 'acct_abcdefgh\t']) {
      const r = await f.call(PERSON, 'charge', { account, plan_handle: handle });
      expect([account, r.stage, r.rulesFired]).toEqual([account, 5, ['target.variant']]);
      expect(textOf(r).replace(DECISION, '')).toBe(GENERIC_REFUSAL_TEXT);
    }
    expect(f.upstream.effects).toEqual([]);
    expect((await f.call(PERSON, 'charge', { account: 'acct_abcdefgh', note: ' Kept As Sent ', plan_handle: handle })).outcome).toBe('allow');
    // forward: the tool receives the canonical value, the one the plan check saw; other arguments are untouched.
    expect((await f.call(PERSON, 'charge_fwd', { account: ' ACCT_abcdefgh ', note: ' Kept As Sent ', plan_handle: handle })).outcome).toBe('allow');
    expect(f.upstream.effects.map((e) => e.args)).toEqual([
      '{"account":"acct_abcdefgh","note":" Kept As Sent "}',
      '{"account":"acct_abcdefgh","note":" Kept As Sent "}',
    ]);
  });

  it('R1-A-12: strict parsing enforces the string-or-null type of where, so [], 0 and {} are refused at stage 5 (review PoC)', async () => {
    const f = r1();
    const handle = (await f.declare(PERSON, { goal: 'g', tools: ['delete_rows'] })).plan_handle as string;
    for (const where of [[], 0, {}, false]) {
      const r = await f.call(PERSON, 'delete_rows', { table: 'users', limit: 5, where, plan_handle: handle });
      expect([JSON.stringify(where), r.stage, r.rulesFired]).toEqual([JSON.stringify(where), 5, ['args.wrong_type']]);
    }
    // null is allowed by the schema and counts as absent: the no-WHERE hold catches it.
    expect(await f.call(PERSON, 'delete_rows', { table: 'users', limit: 5, where: null, plan_handle: handle })).toMatchObject({
      stage: 8, outcome: 'hold', rulesFired: ['rows.no_where'],
    });
    expect(f.upstream.effects).toEqual([]);
  });
});

// ─── D-18-51: the clock alarm ─────────────────────────────────────────────────

describe('D-18-51: the clock alarm in the pipeline', () => {
  it('a call of a tool that needs a plan is refused with CLOCK_UNAVAILABLE after stage 5, before a reconcile, a plan read or an engine; stages 2 to 5, check-backs and tools without a plan answer as before', async () => {
    let alarm = true;
    let asked = 0;
    const plans = { check: vi.fn(PLANS.check) };
    const reconcile = vi.fn(async () => undefined);
    const checkBack = vi.fn(async (): Promise<CallToolResult> => ({ content: [{ type: 'text', text: 'checked' }] }));
    const engine = counting('allow');
    const dispatched: string[] = [];
    const run = createPipeline({
      mode: 'enforce',
      schemas: SCHEMAS,
      isVisible: (tool) => tool !== 'hidden',
      rulebook: RB,
      policyHash: HASH,
      riskEngine: engine,
      plans,
      hooks: { reconcile, checkBack },
      now: () => 5,
      clockRefuses: () => {
        asked += 1;
        return alarm;
      },
      dispatch: async (call): Promise<CallToolResult> => {
        dispatched.push(call.tool);
        return { content: [{ type: 'text', text: 'ran' }] };
      },
    });
    let n = 0;
    const call = (tool: string, args: unknown, role = 'owner', operationId?: string): Promise<PipelineOutcome> =>
      run({
        decisionId: `dec_${String(n++).padStart(22, '0')}`, principal: PRINCIPAL, role, tool, args, signal: new AbortController().signal,
        ...(operationId === undefined ? {} : { operationId }),
      });
    const usable = { table: 't', limit: 1, where: 'id = 1', plan_handle: 'pln_live' };

    // With a usable plan and an operation ID (a reconcile), and without a handle: both refused.
    const refused = await call('delete_rows', usable, 'owner', 'op-1');
    expect(refused).toMatchObject({ stage: 6, outcome: 'deny', rulesFired: ['clock.unavailable'] });
    expect(refused.result.isError).toBe(true);
    expect(textOf(refused)).toBe(`${CLOCK_UNAVAILABLE_TEXT} (decision dec_${'0'.repeat(22)})`);
    expect(await call('drop_db', {})).toMatchObject({ stage: 6, rulesFired: ['clock.unavailable'] });
    expect(reconcile).not.toHaveBeenCalled();
    expect(plans.check).not.toHaveBeenCalled();
    expect(engine.calls).toBe(0);
    // Earlier stages answer as before, without asking the clock.
    expect(await call('hidden', {})).toMatchObject({ stage: 2 });
    expect(await call('drop_db', {}, 'viewer')).toMatchObject({ stage: 4, rulesFired: ['rules.forbidden'] });
    expect(await call('delete_rows', { table: 't' })).toMatchObject({ stage: 5 });
    // A check-back only reads; a tool that needs no plan is not plan-gated.
    expect(await call('delete_rows', { hold_id: 'hold_x' })).toMatchObject({ stage: 3, result: { content: [{ type: 'text', text: 'checked' }] } });
    expect(await call('free', { q: 'x' })).toMatchObject({ stage: 9, outcome: 'allow' });
    expect(await call('export_rows', { table: 't', rows: 2 })).toMatchObject({ stage: 9, outcome: 'allow' });
    expect(dispatched).toEqual(['free', 'export_rows']);
    expect(asked).toBe(2);

    // Cleared: the same call reconciles, passes its plan check and runs.
    alarm = false;
    expect(await call('delete_rows', usable, 'owner', 'op-1')).toMatchObject({ stage: 9, outcome: 'allow' });
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(plans.check).toHaveBeenCalledTimes(1);
    expect(dispatched).toEqual(['free', 'export_rows', 'delete_rows']);
  });
});

describe('21A-06: mergeScores (contracts draft 5.2)', () => {
  it('merges two engines\' scores by maximum per name, keeps the first 16 names in sorted order, and is undefined when empty', () => {
    expect(mergeScores([])).toBeUndefined();
    expect(mergeScores([{}, {}])).toBeUndefined();
    const merged = mergeScores([{ b: 1, a: 5, neg: -3 }, { b: 4, a: 2, neg: -7, c: 0 }])!;
    expect(merged).toEqual({ a: 5, b: 4, c: 0, neg: -3 });
    expect(Object.keys(merged)).toEqual(['a', 'b', 'c', 'neg']);
    expect(Object.isFrozen(merged)).toBe(true);
    const many = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${String(19 - i).padStart(2, '0')}`, i]));
    expect(Object.keys(mergeScores([many])!)).toEqual(Array.from({ length: 16 }, (_, i) => `k${String(i).padStart(2, '0')}`));
  });
});
