/**
 * Targets C and D (22-5): tool calls and plans, through the whole gate. Each case is a new deployment with limits of its
 * own. A few callers (one person with two clients, another person, another role) declare plans and call tools over MCP
 * connections, directly and through `call_tool`, at times at the same moment; approvers decide; time passes. After each
 * step three accounts must agree: `gate-model.ts`, what the agents were told and the evidence says, and the tool
 * server's own list of what arrived: which tool, whose call, which arguments, how often.
 *
 * Sessions, the response hook, crashes and what is on disk when are the guarantees' part (`test/support/guarantees.ts`);
 * raw bytes are target A's. So the state store here is the one in memory, and messages are parsed JSON.
 */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import type { CallToolResult, JSONRPCMessage, Server } from '@modelcontextprotocol/server';
import { createBuildBackend } from '../../src/backend.js';
import type { Principal } from '../../src/contracts.js';
import type { Condition, Rulebook } from '../../src/rulebook/types.js';
import { startAssembled } from '../../src/serve.js';
import { createGateClock } from '../../src/state/memory-store.js';
import { createTestMemoryStateStore } from '../../src/state/test-only.js';
import type { MCPackConfig, ToolDefinition } from '../../src/types.js';
import { assembleEnforcing } from '../support/enforce.js';
import { testPrincipal } from '../support/gate-harness.js';
import { HELD, PLAN_HELD, expectedCall, expectedPlan, onApproval, plain, settled } from './gate-model.js';
import type { Args, Hold, Outcome, Schema, Setup, State, Told, Who } from './gate-model.js';
import { json, render } from './generate.js';
import type { Random } from './generate.js';
import { check } from './model.js';

const HOUR = 3_600_000;
/** Not at the start of a minute or an hour, so what is counted in steps shows. */
const START = Date.UTC(2026, 11, 8, 9, 7, 31, 345);

// ─── The deployment's rules ────────────────────────────────────────────────────
// Every name an agent must not learn has "canary" in it.

const SCHEMAS: Readonly<Record<string, Schema>> = {
  find_note: {
    type: 'object',
    properties: {
      q: { type: 'string', maxLength: 12 }, n: { type: 'integer', minimum: -5 }, x: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 10 }, kind: { enum: ['a', 'b', 7] }, fixed: { const: 'v1' },
      code: { type: 'string', pattern: '^[a-z]+$' }, tags: { type: 'array', items: { type: 'string', maxLength: 4 } }, o: { type: 'object', properties: { a: { type: 'integer' }, b: { type: 'boolean' } }, required: ['a'] },
      u: { anyOf: [{ type: 'string' }, { type: 'integer' }] }, never: false,
    },
    required: ['q'],
  },
  refund: { type: 'object', properties: { invoice: { type: 'string' }, amount: { type: 'number' }, note: { type: 'string', maxLength: 20 } }, required: ['invoice'] },
  mail: { type: 'object', properties: { to: { type: 'array', items: { type: 'string' } }, note: { type: 'string' } }, required: ['to'] },
  deploy: { type: 'object', properties: { service: { type: 'string' }, env: { type: 'string' }, note: { type: 'string' } }, required: ['service'] },
  wipe: { type: 'object', properties: { all: { type: 'boolean' } } },
  payroll_canary: { type: 'object', properties: { note: { type: 'string' } } },
};
const TOOLS = Object.keys(SCHEMAS);
const ROLES = { agent: ['find_note', 'refund', 'mail', 'deploy', 'wipe'], clerk: ['find_note', 'refund', 'payroll_canary'] };
/** Conditions a case takes some of. */
const CONDITIONS: Readonly<Record<'find_note' | 'refund', readonly Omit<Condition, 'id'>[]>> = {
  find_note: [
    { arg: '/n', op: 'gt', value: 40 }, { arg: '/n', op: 'lt', value: 0 }, { arg: '/q', op: 'eq', value: 'Stra\u00dfe', canonicalise: ['trim', 'casefold'] }, { arg: '/q', op: 'eq', value: 'strasse', canonicalise: ['trim', 'casefold'] },
    { arg: '/q', of: 'length', op: 'gt', value: 5 }, { arg: '/q', of: 'bytes', op: 'gt', value: 11 }, { arg: '/tags', op: 'in', value: ['x', 'hot'] }, { arg: '/tags', op: 'notIn', value: ['x', 'y'] },
    { arg: '/tags', of: 'length', op: 'gt', value: 2 }, { arg: '/u', op: 'gt', value: 3 }, { arg: '/o/b', op: 'eq', value: true }, { arg: '/o', op: 'exists' }, { arg: '/code', op: 'matches', value: '^ab' },
    { arg: '/code', op: 'notMatches', value: '^[a-m]+$' }, { arg: '/kind', op: 'notExists' }, { arg: '/q', op: 'matches', value: '^42$', canonicalise: ['digitsOnly', 'stripLeadingZeros'] },
  ],
  refund: [{ arg: '/amount', op: 'gt', value: 9_000 }, { arg: '/invoice', op: 'in', value: ['inv-7', 'inv-8'] }, { arg: '/note', op: 'matches', value: 'urgent' }, { arg: '/note', op: 'notExists' }],
};
/** The one of `refund` that a scene below needs. */
const URGENT = 2;
interface Limits {
  readonly threshold: number;
  readonly window: number;
  readonly mails: number;
  readonly calls: number;
  readonly measure: number;
  readonly planCalls: number;
  readonly planMeasure: number;
  readonly open: number;
  readonly pending: number;
  readonly above: number;
  readonly forward: boolean;
  readonly cap: boolean;
  /** Numbers in {@link CONDITIONS}. */
  readonly deny: readonly number[];
  readonly hold: readonly number[];
}

const conditions = (tool: 'find_note' | 'refund', word: string, picked: readonly number[]): Condition[] => [...new Set(picked.map((n) => n % CONDITIONS[tool].length))].map((n) => ({ id: `canary-${word}-${n}`, ...CONDITIONS[tool][n]! }));
function rulebook(l: Limits): Rulebook {
  const onVariant = l.forward ? 'forward' : 'refuse';
  return {
    version: 1,
    tools: {
      find_note: { needsPlan: false, effect: 'find', sideEffects: 'none', denyIf: conditions('find_note', 'deny', l.deny), hold: { when: conditions('find_note', 'hold', l.hold), approverRole: 'lead-canary' } },
      refund: {
        needsPlan: true, effect: 'refund', measure: { arg: '/amount', unit: 'cents' }, denyIf: conditions('refund', 'deny', l.deny.slice(1)),
        target: { arg: '/invoice', canonicalise: ['trim', 'nfkc', 'casefold', 'stripLeadingZeros'], pattern: 'inv-[0-9]+', onVariant },
        hold: { approvalThreshold: l.threshold, windowSeconds: l.window, when: conditions('refund', 'hold', l.hold.slice(1)), approverRole: 'lead-canary' },
        deadLetter: { role: 'lead-canary' },
      },
      mail: {
        needsPlan: false, effect: 'send', measure: { arg: '/to', of: 'length', unit: 'recipients' }, hold: { approvalThreshold: l.mails, windowSeconds: l.window, approverRole: 'lead-canary' }, deadLetter: { role: 'lead-canary' },
        target: { arg: '/to', each: true, canonicalise: ['trim', 'casefold'], capture: '[a-z0-9.]+@([a-z0-9.-]+)', pattern: '[a-z0-9-]+(?:\\.[a-z0-9-]+)+', onVariant },
      },
      deploy: {
        needsPlan: true, effect: 'ship', sideEffects: 'none', target: { arg: ['/service', '/env'], canonicalise: ['trim', 'casefold'], pattern: ['[a-z][a-z-]*', 'dev|prod'], sensitive: true, onVariant },
        hold: { when: [{ id: 'canary-prod', arg: '/env', op: 'eq', value: 'prod' }], approverRole: 'lead-canary' },
      },
      wipe: { needsPlan: false, forbiddenFor: ['agent'] },
      payroll_canary: { needsPlan: false },
    },
    planApproverRole: 'lead-canary',
    planCaps: {
      '*': { tools: { refund: { calls: l.planCalls, measure: l.planMeasure }, ...(l.cap ? { deploy: { calls: 3 } } : {}) }, maxExpiresInSeconds: 7_200, aboveCapPerDay: l.above },
      clerk: { tools: { refund: { calls: 1, measure: l.planMeasure } }, maxExpiresInSeconds: 7_200, aboveCapPerDay: l.above },
    },
    rollingCaps: [
      { id: 'canary-calls', tools: ['find_note', 'mail'], windowSeconds: l.window, calls: l.calls, roles: ['agent'] },
      { id: 'canary-cents', tools: ['refund'], windowSeconds: 2 * l.window, measure: l.measure, roles: ['agent'] },
    ],
    admission: { openPlans: l.open, pendingHolds: l.pending, perMinute: 100_000, burst: 100_000, deploymentWide: 10_000 },
  };
}

// ─── Making a case ─────────────────────────────────────────────────────────────

interface Ask {
  readonly who: number;
  readonly tool: string;
  readonly nested: boolean;
  /** JSON text. `{p0}` and `{h0}` stand for the handle of plan 0 and the ID of hold 0. */
  readonly args: string;
  readonly meta: readonly number[];
}
type Step =
  /** Sent at the same moment. */
  | { readonly together: readonly Ask[] }
  | { readonly decide: number; readonly plan: boolean; readonly approve: boolean }
  | { readonly wait: number }
  | { readonly look: string; readonly who: number };
interface GateCase {
  readonly limits: Limits;
  readonly steps: readonly Step[];
}

/** One person with two clients, another person, and another role. */
const WHO: readonly Who[] = [['ann', 'desk', 'agent'], ['ann', 'phone', 'agent'], ['bob', 'desk', 'agent'], ['cy', 'desk', 'clerk']].map(([person, client, role]) => ({ person: person!, owner: `${person}/${client}`, role: role! }));
const INVOICES = ['inv-7', 'inv-7', 'inv-7', 'inv-8', 'inv-70', 'INV-7', ' inv-7', 'inv-007', 'inv-7\\n', '\\uff29\\uff2e\\uff36-\\uff17', 'inv-7\\u200b', 'inv-\\u0667', '\\u0456nv-7', 'inv-7;inv-8', 'inv-0', 'inv-000', ''];
const PEOPLE = ['a@x.test', 'b@x.test', 'c@y.test', 'A@X.test', 'a@x.test ', 'a@\\u212a.test', 'a@x.test@y.test', '@x.test', 'a@x.te\\u017ft', 'a@xn--x.test'];
const QUERIES = ['x', 'x', 'x', 'err', '', 'stra\\u00dfe', ' STRASSE', '0042', 'no 42', '\\ud83d\\ude00\\ud83d\\ude00\\ud83d\\ude00', 'twelve chars', 'thirteen char', '\\u00e9\\u00e9\\u00e9\\u00e9\\u00e9\\u00e9'];
const ODD = ['1e999', '-1e999', '9007199254740991', '9007199254740992', '-9007199254740993', '1.0', '1.5', '-0', '0', '-1', '1e2', 'null', 'true', '"7"', '""', '[]', '{}', '[1]', '{"a":1}'];
/** Caller keys of `_meta`: as sent, and which tools' calls pass them on (contracts §4.5). */
const META: readonly (readonly [key: string, value: string, to: readonly string[] | 'all' | 'with trace'])[] = [
  ['traceparent', `"00-${'a'.repeat(32)}-${'b'.repeat(16)}-01"`, 'all'], ['traceparent', `"00-${'0'.repeat(32)}-${'b'.repeat(16)}-01"`, []], ['tracestate', '"k=v,l=w"', 'with trace'], ['tracestate', '"k=v,k=w"', []],
  ['x/lang', '"de"', ['find_note']], ['x/lang', '"DE"', []], ['x/lang', '"deutsch"', []], ['x/level', '3', ['find_note']], ['x/level', '3.5', []], ['x/other', '"de"', []], ['baggage', '"a=b"', []], ['X/lang', '"de"', []],
  ['mcpack/idempotency-key', '"mine"', []], ['MCPack/execution-id', '"mine"', []], ['io.mcpack/operation', '"mine"', []], ['io.modelcontextprotocol/related-task', '{"taskId":"1"}', []], ['x/lang\\u200b', '"de"', []], ['plan_handle', '"{p0}"', []],
];
const quoted = (value: string): string => `"${value}"`;
const list = (values: readonly string[]): string => `[${values.join(',')}]`;
const members = (all: readonly (readonly [string, string] | false)[]): string => `{${all.filter((one) => one !== false).map(([name, value]) => `${quoted(name)}:${value}`).join(',')}}`;

function generate(r: Random): GateCase {
  const threshold = r.pick([0, 4_999, 4_999, 8_191]);
  // What chance almost never makes: 0, one call held under two plans; 1, check-backs; 2, a plan hold past its plan.
  const rare = r.int(12);
  const limits: Limits = {
    threshold, window: r.pick([60, 3_600, 86_400]), mails: r.pick([1, 3, 6]), calls: r.pick([2, 3, 7]), measure: r.pick([9_973, 19_997]), planCalls: r.pick([1, 2, 5]), planMeasure: r.pick([7_919, 19_991]),
    open: rare === 0 ? 32 : r.pick([2, 32, 32]), pending: rare === 0 ? 32 : r.pick(rare === 2 ? [1, 2] : [1, 2, 32]), above: r.pick([1, 3]), forward: r.chance(0.5), cap: r.chance(0.7), deny: rare === 0 ? [] : r.list(0, 2, () => r.int(16)), hold: rare === 0 ? [URGENT] : r.chance(0.3) ? [r.int(16), URGENT] : r.list(0, 2, () => r.int(16)),
  };
  let plans = 0;
  /** A limit, or next to it. */
  const near = (...most: number[]): number => Math.max(0, r.pick(most) + r.pick([-1, 0, 0, 1]));
  const amount = (): string => (r.chance(0.9) ? `${r.pick([1, 100, near(threshold), near(threshold), near(limits.planMeasure), near(limits.measure), near(limits.measure / 2 | 0), near(9_000), threshold >> 1, (threshold >> 1) + 1])}` : r.pick(ODD));
  const argsOf = (tool: string): (readonly [string, string])[] => {
    const maybe = (p: number, name: string, make: () => string): (readonly [string, string])[] => (r.chance(p) ? [[name, make()]] : []);
    const note = maybe(0.3, 'note', () => quoted(r.pick(['x', 'err', 'urgent', 'URGENT'])));
    if (tool === 'refund') return [['invoice', quoted(r.pick(r.chance(0.7) ? INVOICES.slice(0, 5) : INVOICES))], ...maybe(0.98, 'amount', amount), ...note];
    if (tool === 'mail') return [['to', list(r.chance(0.02) ? Array<string>(131).fill('"a@x.test"') : r.list(r.chance(0.95) ? 1 : 0, 4, () => quoted(r.pick(r.chance(0.85) ? PEOPLE.slice(0, 3) : PEOPLE))))], ...note];
    if (tool === 'deploy') return [['service', quoted(r.pick(['web', 'web', 'api', 'Web', 'web,dev']))], ...maybe(0.97, 'env', () => quoted(r.pick(['dev', 'dev', 'dev', 'prod', 'Prod', 'pr\\u043ed', 'dev']))), ...note];
    if (tool !== 'find_note') return tool === 'wipe' ? maybe(0.5, 'all', () => 'true') : note;
    return [
      ['q', quoted(r.pick(QUERIES))], ...maybe(0.2, 'n', () => r.pick(['5', '40', '41', '-5', '-6', '-1', ...ODD])), ...maybe(0.1, 'x', () => r.pick(['1', '0', '10', '9.99', ...ODD])), ...maybe(0.15, 'kind', () => r.pick(['"a"', '7', '"7"', '"c"'])),
      ...maybe(0.1, 'fixed', () => r.pick(['"v1"', '"v1"', '"v2"', '1'])), ...maybe(0.15, 'code', () => r.pick(['"abc"', '"xyz"', '"Abc"', '"abc\\n"', '""'])), ...maybe(0.2, 'tags', () => list(r.list(0, 3, () => r.pick(['"x"', '"y"', '"hot"', '"HOT"', '"fives"', '1'])))),
      ...maybe(0.15, 'o', () => r.pick(['{"a":1}', '{"a":1,"b":true}', '{"b":true}', '{"a":1,"toString":1}', '{"a":1,"constructor":1}'])), ...maybe(0.15, 'u', () => r.pick(['3', '4', '"3"', '1.5', '18014398509481984'])), ...maybe(0.02, 'never', () => r.pick(ODD)),
    ];
  };
  const plan = (who: number, good: boolean): Ask => {
    const tools = good ? ['refund', 'deploy'] : r.list(1, 3, () => r.pick(['refund', 'refund', 'deploy', 'find_note', 'mail', 'wipe', 'payroll_canary', 'no_such']));
    const calls = (): string => (r.chance(0.95) ? `${Math.max(1, near(limits.planCalls, limits.planCalls, 50))}` : r.pick(ODD));
    const limit = (tool: string): string => members([r.chance(0.6) && ['max_calls', calls()], (tool === 'refund' ? r.chance(0.5) : r.chance(0.05)) && ['max_measure', r.chance(0.95) ? `${near(limits.planMeasure, limits.planMeasure >> 1)}` : r.pick(ODD)]]);
    const targets = (tool: string): string => list(tool === 'deploy' ? r.list(1, 2, () => r.pick(['["web","dev"]', '["web","dev"]', '["web","prod"]', '["API","dev"]', ...(good ? [] : ['["web"]', '"web"', '["web","dev","x"]'])])) : r.list(1, 3, () => quoted(r.pick(good ? INVOICES.slice(0, 8) : INVOICES))));
    const all = [
      ['goal', quoted(r.pick(['tidy up', 'pay secret-goal', 'x'.repeat(500), ...(good ? [] : ['x'.repeat(501)])]))], ['tools', list((good ? tools : [...new Set(tools)]).map(quoted))],
      r.chance(good ? 0.5 : 0.8) && ['limits', members(tools.filter((tool, n) => tools.indexOf(tool) === n && r.chance(0.8)).map((tool) => [tool, limit(tool)]))],
      (good || r.chance(0.7)) && ['targets', members([...new Set(tools)].filter((tool) => (tool === 'deploy' ? good || r.chance(0.9) : tool === 'refund' ? r.chance(0.4) : r.chance(0.05))).map((tool) => [tool, targets(tool)]))],
      r.chance(0.9) && ['expires_in_seconds', r.chance(0.97) ? `${r.pick([60, 3_600, 7_200, 7_200, 7_200, 7_201, 604_800])}` : r.pick(ODD)],
      r.chance(0.02) && ['max_calls', '1'],
    ] as (readonly [string, string] | false)[];
    plans += 1;
    return { who, tool: 'declare_intent', nested: r.chance(0.3), args: members(all), meta: [] };
  };
  const call = (who: number): Ask => {
    const tool = r.pick(['refund', 'refund', 'refund', 'refund', 'mail', 'mail', 'find_note', 'find_note', 'find_note', 'deploy', 'deploy', 'wipe', 'payroll_canary', 'no_such', 'search_tools', 'call_tool']);
    let args: (readonly [string, string])[] = argsOf(tool);
    const handle = (): string => (r.chance(0.9) ? `{p${r.chance(0.6) ? Math.min(who, 3) : r.int(plans)}}` : r.pick([`{p${r.int(plans)}}x`, '{c0}', `pln_${'A'.repeat(32)}`, '', '{h0}']));
    if (['refund', 'deploy'].includes(tool) ? r.chance(0.96) : r.chance(0.05)) args.push(['plan_handle', r.chance(0.98) ? quoted(handle()) : r.pick(ODD)]);
    if (r.chance(0.05)) args.push([r.pick(['extra', 'Amount', 'toString', 'constructor', 'planHandle', 'hold_ID']), render(r, json(r, 4))]);
    if (r.chance(0.04) && args.length > 0) args[r.int(args.length)] = [r.pick(args)[0], r.pick(ODD)];
    if (r.chance(0.1)) args = [...(r.chance(0.7) ? [] : args), ['hold_id', r.chance(0.92) ? quoted(r.pick(['{h0}', '{h0}', '{h1}', '{h2}', '{h0}x', '{p0}'])) : r.pick(ODD)]];
    // A name twice is the raw scan's to refuse.
    args = [...new Map(args.map((one) => [one[0], one])).values()];
    return { who, tool, nested: tool === 'search_tools' || tool === 'call_tool' || r.chance(0.4), args: r.chance(0.99) ? members(args) : r.pick(['[]', '7', '"x"']), meta: r.chance(0.8) ? [] : r.list(1, 4, () => r.int(META.length)) };
  };
  /** One call is held, others use what it needs, then it is approved and asked for. */
  const scene = (): Step[] => {
    const who = r.int(3);
    const one = (tool: string, args: string): Step => ({ together: [{ who, tool, nested: false, args, meta: [] }] });
    const refund = (note: string): Step => one('refund', `{"invoice":"inv-7","amount":${(threshold >> 1) + r.int(2)},"plan_handle":"{p${who}}"${note}}`);
    const [held, use] = r.chance(0.6) ? [refund(',"note":"urgent"'), refund('')] : [one('mail', list(r.list(4, 7, () => quoted(r.pick(PEOPLE.slice(0, 3))))).replace(/.*/s, '{"to":$&}')), one('find_note', '{"q":"x"}')];
    return [held, ...r.list(1, 3, () => use), { decide: 0, plan: false, approve: true }, one('refund', '{"hold_id":"{h0}"}')];
  };
  /** One of the three by `rare`, put before all other calls, so that its hold is the first. */
  const rareScene = (): Step[] => {
    const one = (tool: string, args: string): Step => ({ together: [{ who: 2, tool, nested: false, args, meta: [] }] });
    const declare = (more = ''): Step => one('declare_intent', `{"goal":"again","tools":["refund"]${more}}`);
    const mail = (copies: number, more = ''): Step => one('mail', `{"to":${list(Array<string>(copies).fill('"a@x.test"'))}${more}}`);
    // `{l0}` is the newest plan.
    const refund = one('refund', '{"invoice":"inv-7","amount":1,"note":"urgent","plan_handle":"{l0}"}');
    if (rare === 0) return [declare(), refund, declare(), refund];
    if (rare === 2) {
      const lapsed = declare(',"limits":{"refund":{"max_calls":1000000}},"expires_in_seconds":60');
      return [lapsed, { wait: r.pick([60_000, 899_999, 900_000]) }, ...Array.from({ length: limits.pending }, (_, n) => mail(7 + n))];
    }
    const back = (): Step[] => [mail(7, ',"hold_id":"{h0}"'), mail(8, ',"hold_id":"{h0}"'), one('mail', '{"hold_id":"{h0}"}')];
    return [mail(7), ...back(), { decide: 0, plan: false, approve: true }, ...back(), { wait: r.pick([86_399_999, 86_400_000, 90_000_000]) }, ...back()];
  };
  const steps: Step[] = WHO.map((_, who) => ({ together: [plan(who, who < 3)] }));
  const asker = (): number => r.pick([0, 0, 0, 1, 1, 2, 3]);
  steps.push(...r.list(5, 14, (): Step => {
    const kind = r.int(20);
    if (kind < 2) return { wait: r.pick([1, limits.window * 1_000 - 1, limits.window * 1_000, limits.window * 1_100, 59_999, HOUR, 2 * HOUR - 1, 2 * HOUR, 24 * HOUR]) };
    if (kind < 6) return { decide: r.int(3), plan: r.chance(0.4), approve: r.chance(0.8) };
    if (kind === 6) return { look: r.pick(['note', 'refund invoice', 'payroll canary', 'wipe all', 'canary', 'lead']), who: r.int(WHO.length) };
    if (kind === 7) return { together: [plan(r.int(WHO.length), r.chance(0.4))] };
    const who = asker();
    const first = call(who);
    // Several at once: the same call, by one person's clients or by the way it is sent, or others.
    const more = r.chance(0.7) ? [] : r.list(1, 3, () => (r.chance(0.7) ? { ...first, nested: r.chance(0.5) || first.tool === 'search_tools' || first.tool === 'call_tool', who: r.chance(0.8) ? who : asker() } : call(asker())));
    // Or the same call a few times in a row, up to a cap and over it.
    return { together: [first, ...more] };
  }).flatMap((step) => (Object.hasOwn(step, 'together') && r.chance(0.35) ? Array<Step>(r.pick([2, 3])).fill(step) : [step])));
  if (r.chance(0.3)) steps.splice(WHO.length + r.int(steps.length - WHO.length + 1), 0, ...scene());
  if (rare < 3) steps.splice(WHO.length, 0, ...rareScene());
  return { limits, steps };
}

// ─── A deployment ──────────────────────────────────────────────────────────────

interface Arrival {
  readonly tool: string;
  readonly args: Args;
  readonly owner: string;
  readonly meta: unknown;
  readonly key: string | undefined;
  readonly holdId: string | undefined;
}
const fails = (args: Args): boolean => args['q'] === 'err' || args['note'] === 'err';
/** The one tool server, and its own list of what arrived. A second one joins here. */
function toolServer(arrived: Arrival[]): ReturnType<typeof createBuildBackend> {
  return createBuildBackend(TOOLS.map((name) => ({
    name, description: `The tool ${name}`, inputSchema: SCHEMAS[name] as ToolDefinition['inputSchema'],
    handler: async (args, ctx): Promise<string | CallToolResult> => {
      const n = arrived.push({ tool: name, args: structuredClone(args) as Args, owner: ownerOf(ctx.principal), meta: ctx.meta, key: ctx.idempotencyKey, holdId: ctx.holdId }) - 1;
      await undefined;
      return fails(args) ? { content: [{ type: 'text', text: `did-${n}` }], isError: true } : `did-${n}`;
    },
  })));
}

const ownerOf = (principal: Principal): string => `${principal.subject}/${principal.clientId}`;
export const principalOf = (person: string, client: string): Principal => testPrincipal({ kind: 'verified', issuer: 'https://issuer.test.invalid', subject: person, clientId: client, tenant: 'corp/t1' });
/** The same keys in each run, so that a case is the same again but for its random IDs. */
export const KEYS = Object.fromEntries(['request', 'requestState', 'content', 'webhook', 'principal'].map((id) => [id, { active: { id, key: createHash('sha256').update(id).digest() } }])) as unknown as MCPackConfig['keys'];

export interface Reply {
  readonly result?: CallToolResult;
  readonly error?: { readonly code: number; readonly message: string };
}
interface Entry {
  readonly phase: string;
  readonly decisionId: string;
  readonly tool: string | null;
  readonly rulesFired: readonly string[];
  readonly facts: Readonly<Record<string, unknown>> | null;
  readonly holdId: string | null;
  readonly outcome: string;
}

/** One MCP connection to `server`, and how to ask something over it. */
export async function connect(server: Pick<Server, 'connect'>): Promise<(method: string, params: string) => Promise<Reply>> {
  const [far, near] = InMemoryTransport.createLinkedPair();
  const waiting = new Map<unknown, (reply: Reply) => void>();
  near.onmessage = (message) => void ('id' in message && waiting.get(message.id)?.(message as Reply));
  await server.connect(far);
  await near.start();
  const ask = (method: string, params: string): Promise<Reply> => {
    const id = waiting.size + 1;
    const answer = new Promise<Reply>((resolve) => waiting.set(id, resolve));
    void near.send(JSON.parse(`{"jsonrpc":"2.0","id":${id},"method":${JSON.stringify(method)},"params":${params}}`) as JSONRPCMessage);
    return answer;
  };
  await ask('initialize', '{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"fuzz","version":"1.0.0"}}');
  await near.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  return ask;
}

async function startWorld(limits: Limits) {
  let wall = START;
  const arrived: Arrival[] = [];
  const book = rulebook(limits);
  const store = createTestMemoryStateStore({ clock: createGateClock({ wall: () => wall }) });
  const meta = [{ key: 'x/lang', type: 'string', chars: 'a-z', maxBytes: 5 }, { key: 'x/level', type: 'integer' }] as const;
  const config: MCPackConfig = {
    roles: { ...Object.fromEntries(Object.entries(ROLES).map(([role, tools]) => [role, { tools }])), 'lead-canary': { tools: [] } },
    rulebook: { ...book, tools: { ...book.tools, find_note: { ...book.tools['find_note']!, meta } } },
    keys: KEYS,
    roleMapping: (principal) => WHO.find(({ owner }) => owner === ownerOf(principal))?.role ?? 'lead-canary',
    callerStatus: async () => true,
  };
  const { gate, handle } = await startAssembled(assembleEnforcing(config, { ...toolServer(arrived), serverInfo: { name: 'fuzz', version: '1.0.0' }, store }));
  /** One MCP connection for each caller. */
  const connections = await Promise.all(WHO.map(async ({ owner }) => {
    const [person, client] = owner.split('/') as [string, string];
    return connect(gate.newServer(principalOf(person, client)));
  }));
  const read = new Set<string>();
  /** The records written since the last look, once nothing runs any more. */
  const written = async (): Promise<Entry[]> => {
    await gate.runsIdle();
    await gate.workIdle();
    await gate.settlementsIdle();
    const entries: Entry[] = [];
    for await (const [key, { value }] of store.scan('evidence/')) {
      if (read.has(key)) continue;
      read.add(key);
      const { phase, decisionId, tool, rulesFired, facts, holdId, outcome } = value as Entry;
      entries.push({ phase, decisionId, tool, rulesFired, facts, holdId, outcome });
    }
    return entries;
  };
  const setup: Setup = { book, schemas: SCHEMAS, roles: ROLES, fails };
  return { setup, gate, handle, arrived, claimed: new Set<number>(), expired: new Set<string>(), connections, written, move: (ms: number) => void (wall += ms) };
}
let world: Awaited<ReturnType<typeof startWorld>>;

// ─── Judging ───────────────────────────────────────────────────────────────────

interface Sent {
  readonly ask: Ask;
  readonly args: unknown;
  readonly reply: Reply;
}

/** How often the cases made what chance rarely does, for the campaign's report. */
const seen = { 'same call held under two plans': 0, 'check-back with the hold\'s arguments': 0, 'check-back with others': 0, 'check-back a day after a run': 0, 'a hold asked for while a plan hold outlives its plan': 0 };
function tally(before: State, after: State, sent: readonly Sent[], records: readonly Entry[]): void {
  const waits = (old: Hold, hold: Hold): boolean => old.status === 'pending' && before.now < old.expiresAt && old.by.owner === hold.by.owner && old.tool === hold.tool;
  for (const hold of after.holds.slice(before.holds.length)) if (before.holds.some((old) => waits(old, hold) && old.key !== hold.key && plain(old.args) === plain(hold.args))) seen['same call held under two plans'] += 1;
  const asksForAHold = records.some(({ phase, rulesFired }) => phase === 'held' || rulesFired.some((rule) => rule.endsWith('pending_hold_limit')));
  for (const { ask, args } of sent) {
    if (asksForAHold && before.plans.some((plan) => plan.by.person === WHO[ask.who]!.person && plan.holdId !== undefined && plan.status !== 'approved' && before.now >= plan.expiresAt && before.now < plan.at + 900_000)) seen['a hold asked for while a plan hold outlives its plan'] += 1;
    const { hold_id: id, plan_handle: _, ...rest } = args as Args;
    const hold = before.holds.find((one) => one.id === id && one.by.owner === WHO[ask.who]!.owner && one.tool === ask.tool);
    if (hold === undefined) continue;
    if (Object.keys(rest).length > 0) seen[plain(rest) === plain(hold.args) ? 'check-back with the hold\'s arguments' : 'check-back with others'] += 1;
    if (hold.status === 'completed' && before.now - hold.endedAt! >= 86_400_000) seen['check-back a day after a run'] += 1;
  }
}

/** What `_meta` the tool must have been given. */
function passedOn({ tool, meta }: Ask): unknown {
  const last = new Map(meta.map((n) => [META[n]![0], META[n]!]));
  const trace = last.get('traceparent')?.[2] === 'all';
  const kept = [...last.values()].filter(([, , to]) => to === 'all' || (to === 'with trace' ? trace : to.includes(tool)));
  return kept.length === 0 ? undefined : Object.fromEntries(kept.map(([key, value]) => [key, JSON.parse(value) as unknown]));
}

const textOf = (reply: Reply): string => (reply.result?.content[0] as { text?: string } | undefined)?.text ?? '';
/** What the answer told, when it says what `outcome` says; else undefined. */
function fits({ says }: Outcome, { ask, reply }: Sent): Told | undefined {
  const text = textOf(reply);
  if (reply.result?.content.length !== 1) return undefined;
  if (says instanceof RegExp) return says.test(text) ? {} : undefined;
  if ('ran' in says) {
    const got = world.arrived[Number(/^did-(\d+)$/.exec(text)?.[1] ?? -1)];
    const mine = got !== undefined && got.holdId === undefined && got.tool === ask.tool && got.owner === WHO[ask.who]!.owner;
    return mine && plain(got.args) === plain(says.ran) && isDeepStrictEqual(got.meta === undefined ? undefined : { ...got.meta }, passedOn(ask)) ? {} : undefined;
  }
  if (!text.startsWith('{') || reply.result.isError === true) return undefined;
  const told = JSON.parse(text) as Told & Readonly<Record<string, unknown>>;
  if ('held' in says) {
    const { status, hold_id: id = '', expires_at: until, decision, message, ...more } = told;
    const asIs = typeof says.held === 'string' ? id === says.held : !says.held.includes(id);
    const good = status === 'held' && /^hold_[\w-]{20,}$/.test(id) && asIs && (says.decision === undefined || decision === says.decision) && Object.keys(more).length === 0 && HELD(id).exec(String(message))?.[1] === decision;
    return good && Date.parse(until!) === says.until ? told : undefined;
  }
  const { plan_handle: handle = '', hold_id: id, expires_at: until, ...more } = told;
  if (!/^pln_[\w-]{32}$/.test(handle)) return undefined;
  if (says.plan === 'held') return id !== undefined && until === undefined && isDeepStrictEqual(more, { status: 'held', message: PLAN_HELD }) ? told : undefined;
  return id === undefined && plain(more) === plain({ status: 'approved', ...says.echo }) && Date.parse(until!) === says.until ? told : undefined;
}

/** `left` without the one record of this answer; undefined without one. */
function without(left: readonly Entry[], { record: want }: Outcome, { ask, reply }: Sent): Entry[] | undefined {
  if (want === undefined) return [...left];
  const id = /(?:decision |")(dec_[\w-]{22})/.exec(textOf(reply))?.[1];
  const tool = want.rules?.includes('tool.unknown') === true ? undefined : ask.tool;
  const at = left.findIndex(({ phase, rulesFired, decisionId, tool: named, facts }) =>
    phase === want.phase && (id === undefined || decisionId === id) && (tool === undefined || named === tool || phase === 'plan') &&
    (want.rules === undefined || (want.all === true ? isDeepStrictEqual([...new Set(rulesFired)].sort(), [...new Set(want.rules)].sort()) : rulesFired.length > 0 && rulesFired.every((rule) => want.rules!.includes(rule)))) &&
    (want.measure === undefined || facts?.['measure'] === want.measure));
  return at < 0 ? undefined : left.filter((_, n) => n !== at);
}

const outcomes = (s: State, { ask, args }: Sent): Outcome[] => (ask.tool === 'declare_intent' ? expectedPlan : (state: State, setup: Setup, who: Who, sent: Args) => expectedCall(state, setup, who, ask.tool, sent))(s, world.setup, WHO[ask.who]!, args as Args);

/** The state after `sent`, when some order of the calls explains every answer and, with `records`, every record. */
function explain(s: State, sent: readonly Sent[], records?: readonly Entry[]): State | undefined {
  if (sent.length === 0) return records === undefined || records.length === 0 ? s : undefined;
  for (const one of sent) {
    for (const outcome of outcomes(s, one)) {
      const told = fits(outcome, one);
      const left = records === undefined || told === undefined ? records : without(records, outcome, one);
      if (told === undefined || (records !== undefined && left === undefined)) continue;
      const end = explain(outcome.after(told), sent.filter((other) => other !== one), left);
      if (end !== undefined) return end;
    }
  }
  return undefined;
}

/** A reply's JSON without its random IDs, in which any word could turn up by chance. */
const bare = (reply: Reply): string => JSON.stringify(reply).replace(/\b(?:dec|pln|hold|ses)_[\w-]{16,}/g, '');
/** Nothing an agent reads may name a hidden tool, a rule, a cap or an approver's role, save a name it sent itself. */
function tellsNothing(reply: Reply, ask: { readonly who: number; readonly tool?: string }): void {
  const text = bare(reply).replace(`Unknown tool: ${ask.tool}`, '').replaceAll('payroll_canary', WHO[ask.who]!.role === 'clerk' ? '' : 'payroll_canary');
  check(!/canary|secret|rulesFired|approver|threshold/i.test(text), 'an answer holds nothing hidden', { ask, reply });
}

/** Once settled: what each new arrival was for, and that nothing else arrived. */
function arrivals(sent: readonly Sent[]): void {
  for (const { reply } of sent) {
    const n = Number(/^did-(\d+)$/.exec(textOf(reply))?.[1] ?? -1);
    const held = world.arrived[n]?.holdId !== undefined;
    check(n < 0 || held || !world.claimed.has(n), 'one run gives one answer', { n });
    if (n >= 0) world.claimed.add(n);
  }
  check(world.claimed.size === world.arrived.length, 'nothing arrives at the tool that no answer tells of', world.arrived.filter((_, n) => !world.claimed.has(n)));
  // A direct call's handler gets none (`MCPackHandlerContext`): never the caller's own.
  const keys = world.arrived.filter(({ holdId }) => holdId !== undefined).map(({ key }) => key);
  check(world.arrived.every(({ holdId, key }) => (holdId === undefined ? key === undefined : key?.startsWith('mcpack-idk2-'))), 'only a run on approval has a key, and it is the gate\'s', world.arrived);
  check(new Set(keys).size === keys.length, 'each run has a key of its own', keys);
}

/** What is left without the records that no answer names: one for each run that ended, and one for each hold found past its time (§5.1). */
function finished(s: State, records: readonly Entry[], runs: number): Entry[] {
  const of = (...phases: string[]): Entry[] => records.filter(({ phase }) => phases.includes(phase));
  check(of('completed', 'uncertain').length === runs, 'each run is recorded once when it ends', { records, runs });
  lapsed(s, records);
  return records.filter(({ phase }) => !['completed', 'uncertain', 'expired'].includes(phase));
}

/** The records of holds found past their time (§5.1), each once; what is left is returned. */
function lapsed(s: State, records: readonly Entry[]): Entry[] {
  for (const { holdId } of records.filter(({ phase }) => phase === 'expired')) {
    const late = s.holds.some(({ id, status, expiresAt }) => id === holdId && status === 'pending' && s.now >= expiresAt);
    check(late && !world.expired.has(holdId!), 'a hold ends once, after its time', { holdId, records });
    world.expired.add(holdId!);
  }
  return records.filter(({ phase }) => phase !== 'expired');
}

/**
 * The records of one decision, and no other: the `approval` with what was decided, then for a run its `authorized` and its
 * one end, or for a refused run its refusal (contracts §9.2). Of a refusal only that it names the hold is judged.
 */
function accounted(records: readonly Entry[], id: string, approve: boolean, status: Hold['status'] | 'plan'): void {
  const run = status === 'completed' || status === 'uncertain';
  const want = [approve ? 'approval allow approval.approved' : 'approval deny approval.denied', ...(run ? ['authorized allow hold.run', `${status} allow`] : status === 'refused' ? ['completed deny'] : [])];
  const got = records.map(({ phase, outcome, rulesFired, holdId }) => (holdId !== id ? 'of another hold' : `${phase} ${outcome}${phase === 'approval' || phase === 'authorized' ? ` ${rulesFired.join()}` : ''}`));
  check(plain(got.sort()) === plain(want.sort()), 'a decision leaves its records and no other', { records, want });
}

async function together(before: State, asks: readonly Ask[]): Promise<State> {
  const first = world.arrived.length;
  const fill = (text: string): string => text.replace(/\{([phcl])(\d)\}/g, (_, what: string, n: string) => {
    if (what === 'l') return before.plans.at(-1)?.handle ?? 'pln_none';
    const all = what === 'h' ? before.holds.map(({ id }) => id) : before.plans.map(({ handle }) => handle);
    const one = all[Number(n) % Math.max(1, all.length)] ?? `${what}ln_none`;
    // A handle cut short.
    return what === 'c' ? one.slice(0, -1) : one;
  });
  const sent = await Promise.all(asks.map(async (ask): Promise<Sent> => {
    const args = fill(ask.args);
    const meta = ask.meta.length === 0 ? '' : `,"_meta":${members([...new Map(ask.meta.map((n) => [META[n]![0], [META[n]![0], fill(META[n]![1])] as const])).values()])}`;
    const params = ask.nested ? `{"name":"call_tool","arguments":{"name":"${ask.tool}","arguments":${args}}${meta}}` : `{"name":"${ask.tool}","arguments":${args}${meta}}`;
    return { ask, args: JSON.parse(args) as unknown, reply: await world.connections[ask.who]!('tools/call', params) };
  }));
  const records = await world.written();
  for (const { ask, reply } of sent) tellsNothing(reply, ask);
  const others = finished(before, records, world.arrived.length - first);
  // Arguments that are no object never reach a rule: the protocol's own error, or `call_tool`'s fixed one with its record.
  const odd = sent.filter(({ args }) => typeof args !== 'object' || Array.isArray(args));
  for (const { ask, reply } of odd) check(ask.nested ? textOf(reply) === 'call_tool requires {"name": string, "arguments": object}.' : reply.error?.code === -32602, 'arguments that are no object are refused as such', reply);
  const shapes = others.filter(({ rulesFired }) => rulesFired[0] === 'call_tool.shape');
  check(shapes.length === odd.filter(({ ask }) => ask.nested).length, 'a call_tool of the wrong shape is recorded', shapes);
  const calls = sent.filter((one) => !odd.includes(one));
  const rest = others.filter((one) => !shapes.includes(one));
  const after = explain(before, calls, rest);
  if (after === undefined) {
    const told = calls.map((one) => ({ who: one.ask.who, tool: one.ask.tool, args: one.args, reply: textOf(one.reply) || one.reply, allowed: outcomes(before, one).map(({ says, record }) => ({ says: says instanceof RegExp ? says.source : says, record })) }));
    check(explain(before, calls) !== undefined, 'every answer is one the rules allow', { records: rest, told, arrived: world.arrived.slice(first), waits: [before.now, before.plans, before.holds] });
    check(false, 'each decision leaves the record the documents name', { records: rest, told });
  }
  arrivals(sent);
  tally(before, after, calls, rest);
  return settled(after);
}

const LEAD = principalOf('lead', 'console');
async function decide(s: State, { decide: n, plan, approve }: Extract<Step, { decide: number }>): Promise<State> {
  const plans = s.plans.filter(({ status, expiresAt }) => status === 'pending' && s.now < expiresAt);
  const holds = s.holds.filter(({ status, expiresAt }) => status === 'pending' && s.now < expiresAt);
  const one = plan ? plans[n % plans.length] : holds[n % holds.length];
  if (one === undefined) return s;
  const id = 'handle' in one ? one.holdId! : one.id;
  const queue = world.handle.approvals;
  const view = await queue.get(LEAD, id);
  check(view?.status === 'pending', 'an approver sees the hold that waits', { id, view });
  const first = world.arrived.length;
  await queue.decide(LEAD, id, { decision: approve ? 'approve' : 'deny', statementDigest: view.statementDigest });
  const records = lapsed(s, await world.written());
  const ran = world.arrived.slice(first);
  if ('handle' in one) {
    accounted(records, id, approve, 'plan');
    check(ran.length === 0, 'the approval of a plan runs nothing', ran);
    return { ...s, plans: s.plans.map((other) => (other === one ? { ...one, status: approve ? 'approved' : 'denied' } : other)) };
  }
  const { runs, secret, args, after } = onApproval(s, world.setup, one);
  const must = approve ? runs : false;
  check(ran.length === (must ?? ran.length > 0 ? 1 : 0), 'an approved call runs once, if the rules still allow it', { hold: one, ran, must, records });
  check(ran.every((got) => got.holdId === id && got.tool === one.tool && got.owner === one.by.owner && got.meta === undefined && plain(got.args) === plain(args)), 'an approved call runs with what was approved', { hold: one, ran });
  if (ran.length > 0) world.claimed.add(first);
  arrivals([]);
  const status = !approve ? 'denied' : ran.length === 0 ? 'refused' : fails(args!) && world.setup.book.tools[one.tool]!.sideEffects !== 'none' ? 'uncertain' : 'completed';
  accounted(records, id, approve, status);
  const next: Hold = { ...one, status, secret, endedAt: s.now, ...(ran.length > 0 ? { result: `did-${first}` } : {}) };
  const then = ran.length > 0 ? settled(after()) : s;
  return { ...then, holds: s.holds.map((other) => (other === one ? next : other)) };
}

/** What an agent can look up: the fixed list, and its own role's tools (contracts §4.1). */
async function look(who: number, query: string): Promise<void> {
  const ask = world.connections[who]!;
  const listed = await ask('tools/list', '{}');
  tellsNothing(listed, { who });
  const names = ((listed.result as unknown as { tools: { name: string }[] }).tools).map(({ name }) => name);
  check(isDeepStrictEqual(names.sort(), ['call_tool', 'declare_intent', 'search_tools']), 'the list holds the three standard tools', names);
  const found = await ask('tools/call', `{"name":"search_tools","arguments":{"query":${JSON.stringify(query)}}}`);
  tellsNothing(found, { who });
  const text = bare(found);
  const role = WHO[who]!.role as keyof typeof ROLES;
  check(TOOLS.every((name) => ROLES[role].includes(name) || !text.includes(name)), 'a search finds only the tools of the role', found);
  check(!/4999|8191|9973|19997|7919|19991/.test(text), 'a search tells no cap', found);
}

async function runCase(c: GateCase): Promise<void> {
  world = await startWorld(c.limits);
  let s: State = { now: START, uses: [], plans: [], holds: [] };
  for (const step of c.steps) {
    if ('together' in step) s = await together(s, step.together);
    else if ('decide' in step) s = await decide(s, step);
    else if ('look' in step) await look(step.who, step.look);
    else {
      world.move(step.wait);
      s = { ...s, now: s.now + step.wait };
    }
  }
  await world.handle.destroy();
}

export const gate = {
  summary: (): string => Object.entries(seen).map(([what, times]) => `${what}: ${times}`).join('\n'),
  /** Text that no log line may hold. */
  secrets: ['secret-goal', 'pln_', 'hold_'],
  generate,
  run: runCase,
  close: async (): Promise<void> => undefined,
};
