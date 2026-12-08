/**
 * The plan-hint rules of ADR-003 §1 (a), (c) and (d) against a fake
 * PlanLookup and a deterministic test engine: PH-1 (hints only for visible
 * tools), PH-3 (engine never reached without a usable plan; static rules
 * first), PH-4 (fixed texts only). PH-2 (timing) and PH-5 (caps) belong to
 * 18-08's plan store.
 */
import { describe, expect, it } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { StrictSchema } from '../src/canonical.js';
import type { Principal } from '../src/contracts.js';
import type { Decision, RiskEngine } from '../src/engine/risk-engine.js';
import { createPipeline } from '../src/pipeline/stages.js';
import type { PlanCheck, PlanLookup } from '../src/pipeline/stages.js';
import { GENERIC_REFUSAL_TEXT, PLAN_HINT_TEXTS, PLAN_REQUIRED_TEXT } from '../src/pipeline/refusals.js';
import type { PlanHint } from '../src/pipeline/refusals.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import type { ToolDefinition } from '../src/types.js';

const ME: Principal = Object.freeze({
  kind: 'static', issuer: 'static', subject: 'me', tenant: 't', delegation: [], scopes: [], budgetKey: 'me', userKey: 'me',
}) as Principal;

const TOOLS: ToolDefinition[] = [
  { name: 'transfer', inputSchema: { type: 'object', properties: { to: { type: 'string' }, n: { type: 'integer' } }, required: ['n'] } },
  { name: 'secret_tool', inputSchema: { type: 'object', properties: { to: { type: 'string' }, n: { type: 'integer' } } } },
  { name: 'wipe', inputSchema: { type: 'object', properties: { n: { type: 'integer' } } } },
];
const ROLES = { agent: { tools: ['transfer', 'wipe'] }, lead: { tools: '*' as const } };
const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    transfer: { needsPlan: true, effect: 'transfer', measure: { arg: '/n', unit: 'units' } },
    secret_tool: { needsPlan: true, effect: 'secret' },
    wipe: { needsPlan: true, effect: 'wipe', forbiddenFor: ['agent'] },
  },
  planApproverRole: 'lead',
  planCaps: {},
};
const RB = normaliseRulebook(RULEBOOK, { tools: TOOLS, roles: ROLES, mode: 'enforce', keys: true, warn: () => undefined });
const SCHEMAS = new Map(TOOLS.map((t) => [t.name, t.inputSchema as StrictSchema]));
const VISIBLE: Record<string, readonly string[]> = { agent: ['transfer', 'wipe'], lead: ['transfer', 'secret_tool', 'wipe'] };

type PlanState = 'none' | 'live' | 'expired' | 'garbage' | 'foreign' | 'pending' | 'not_in_plan' | 'over_limits';
const HANDLE: Record<Exclude<PlanState, 'none'>, string> = {
  live: 'pln_live', expired: 'pln_expired', garbage: 'pln_garbage', foreign: 'pln_foreign',
  pending: 'pln_pending', not_in_plan: 'pln_notin', over_limits: 'pln_over',
};

/** The fake plan store: one lookup path for every handle; a foreign handle reads exactly like garbage. */
const PLANS: PlanLookup = {
  check: ({ handle, principal }): PlanCheck => {
    const owner = handle === 'pln_foreign' ? 'someone_else' : principal.budgetKey;
    const known: Record<string, PlanHint | 'ok'> = {
      pln_live: 'ok', pln_expired: 'expired', pln_foreign: 'ok', pln_pending: 'pending', pln_notin: 'not_in_plan', pln_over: 'over_limits',
    };
    const state = known[handle];
    if (state === undefined || owner !== principal.budgetKey) return { ok: false, hint: 'invalid', rule: 'plan.unknown_or_other_principal' };
    if (state !== 'ok') return { ok: false, hint: state, rule: `plan.${state}` };
    return { ok: true, plan: { id: 'p', tools: ['transfer'], limits: {}, used: {}, targets: {}, expiresAt: 99 } };
  },
};

function testEngine(outcome: Decision['outcome']): RiskEngine & { calls: number } {
  const engine = {
    name: 'test', version: '1', calls: 0,
    evaluateCall(ctx: { decisionId: string; policyHash: Decision['policyHash'] }): Decision {
      engine.calls += 1;
      return {
        outcome, decisionId: ctx.decisionId, policyHash: ctx.policyHash, engine: { name: 'test', version: '1' },
        scores: { risk: 0.5 }, rulesFired: outcome === 'allow' ? [] : [{ id: `secret.rule.${outcome}`, detail: 'n=4999' }],
      };
    },
  };
  return engine;
}

const HELD: CallToolResult = { content: [{ type: 'text', text: '{"status":"held"}' }] };

function pipeline(engine: RiskEngine, plans: PlanLookup = PLANS) {
  const run = createPipeline({
    schemas: SCHEMAS,
    isVisible: (tool, role) => role !== undefined && (VISIBLE[role] ?? []).includes(tool),
    rulebook: RB,
    policyHash: policyHash(RB),
    riskEngine: engine,
    plans,
    hooks: { admitHold: () => HELD },
    dispatch: async () => ({ content: [{ type: 'text', text: 'ran' }] }),
  });
  let n = 0;
  return (tool: string, args: Record<string, unknown>, role = 'agent') =>
    run({ decisionId: `dec_${String(n++).padStart(22, 'a')}`, principal: ME, role, tool, args, now: 1, signal: new AbortController().signal });
}

const argsFor = (state: PlanState, extra: Record<string, unknown> = {}): Record<string, unknown> =>
  state === 'none' ? { n: 4999, to: 'acct_1', ...extra } : { n: 4999, to: 'acct_1', plan_handle: HANDLE[state], ...extra };

/** The answer with its decision ID normalised. */
const wire = (result: CallToolResult): string => JSON.stringify(result).replace(/dec_[A-Za-z0-9_-]{22}/g, 'dec_X');
const textOf = (result: CallToolResult): string => (result.content[0] as { text: string }).text;
const STATES: PlanState[] = ['none', 'live', 'expired', 'garbage', 'foreign', 'pending', 'not_in_plan', 'over_limits'];

describe('plan hints (ADR-003 §1 rules a, c, d)', () => {
  it('PH-1: every plan-check failure, repeated on a tool outside the caller\'s role, answers Unknown tool and never a hint', async () => {
    const engine = testEngine('allow');
    const call = pipeline(engine);
    for (const state of STATES) {
      // Visible: a hint (or PLAN_REQUIRED, or the run for a live plan).
      const visible = await call('transfer', argsFor(state));
      expect(visible.stage, state).toBe(state === 'live' ? 9 : 6);
      // Hidden: the same plan state on secret_tool gives exactly Unknown tool.
      const hidden = await call('secret_tool', argsFor(state));
      expect(hidden.result, state).toEqual({ content: [{ type: 'text', text: 'Unknown tool: secret_tool' }], isError: true });
      for (const text of [...Object.values(PLAN_HINT_TEXTS), PLAN_REQUIRED_TEXT]) expect(textOf(hidden.result)).not.toContain(text);
    }
    expect(engine.calls).toBe(1); // the live visible call only
  });

  it('PH-3: engine x plan state x forbidden tool, exact public answers; zero evaluations without a usable plan', async () => {
    const answers = new Map<string, string[]>();
    for (const outcome of ['deny', 'hold', 'allow'] as const) {
      const engine = testEngine(outcome);
      const call = pipeline(engine);
      for (const state of ['none', 'live', 'expired', 'garbage', 'foreign'] as const) {
        const before = engine.calls;
        const result = (await call('transfer', argsFor(state))).result;
        const list = answers.get(state) ?? [];
        list.push(wire(result));
        answers.set(state, list);
        if (state === 'live') {
          expect(engine.calls - before).toBe(1);
          if (outcome === 'deny') expect(wire(result)).toBe(wire({ content: [{ type: 'text', text: `${GENERIC_REFUSAL_TEXT} (decision dec_${'0'.repeat(22)})` }], isError: true }));
          if (outcome === 'hold') expect(result).toEqual(HELD);
          if (outcome === 'allow') expect(textOf(result)).toBe('ran');
        } else {
          expect(engine.calls - before, `${outcome}/${state}`).toBe(0);
        }
        // The forbidden tool gives the generic refusal in every plan state, before the plan checks.
        const forbidden = await call('wipe', argsFor(state));
        expect(forbidden.stage).toBe(4);
        expect(wire(forbidden.result)).toBe(wire({ content: [{ type: 'text', text: `${GENERIC_REFUSAL_TEXT} (decision dec_${'0'.repeat(22)})` }], isError: true }));
      }
      // Never a rule ID, detail or score on the wire.
      for (const list of answers.values()) for (const text of list) expect(text).not.toMatch(/secret\.rule|4999|risk/);
    }
    // Every state without a usable plan: byte-identical across the three engines.
    for (const state of ['none', 'expired', 'garbage', 'foreign']) {
      const list = answers.get(state)!;
      expect(new Set(list).size, state).toBe(1);
    }
    // A foreign handle reads exactly like a garbage one.
    expect(answers.get('foreign')).toEqual(answers.get('garbage'));
  });

  it('PH-4: over random plans, limits, tools and requests, every hint is one of the five fixed texts plus a decision ID', async () => {
    let a = 0x18070004;
    const next = (): number => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), a | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const hints: PlanHint[] = ['invalid', 'pending', 'expired', 'not_in_plan', 'over_limits'];
    const allowed = new Set([...Object.values(PLAN_HINT_TEXTS), PLAN_REQUIRED_TEXT]);
    const seen = new Set<string>();
    for (let i = 0; i < 500; i++) {
      const hint = hints[Math.floor(next() * hints.length)]!;
      const limit = Math.floor(next() * 1e6);
      // A plan store whose refusal carries values in its rule (evidence only); none may reach the wire.
      const plans: PlanLookup = { check: () => ({ ok: false, hint, rule: `plan.${hint}.limit=${limit}.plan=pln_${i}` }) };
      const call = pipeline(testEngine('allow'), plans);
      const n = Math.floor(next() * 1e5);
      const to = `acct_${Math.floor(next() * 1e9)}`;
      const outcome = await call('transfer', next() < 0.2 ? { n, to } : { n, to, plan_handle: `pln_${Math.floor(next() * 1e9)}` });
      const text = textOf(outcome.result);
      const match = /^(.*) \(decision dec_[A-Za-z0-9_-]{22}\)$/.exec(text);
      expect(match, text).not.toBeNull();
      expect(allowed.has(match![1]!), text).toBe(true);
      for (const value of [String(limit), String(n), to, 'transfer', `pln_${i}`]) expect(match![1]!).not.toContain(value);
      seen.add(match![1]!);
    }
    expect(seen.size).toBe(6);
  });
});
