/**
 * Sessions and the response hook on runs on approval and check-backs (21C contracts §1.4, §2.4, §2.5; PR 9): the rest of
 * RH-2, SS-3, SS-4 and SS-5, SS-6, XA-1 and XA-2. A whole gate on the stores of `support/session-copies.ts`: what a
 * crash at the moment of an answer would leave in the file is the judge. The four modes of a server: `answer-check.test.ts`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { httpUpstreamFailure } from '../src/backend.js';
import type { CallContext, GateMode, Principal, ResponseContext, ResponseOutput, RiskEngine } from '../src/contracts.js';
import { MCPackEngine } from '../src/core.js';
import { createGate } from '../src/gate.js';
import { createHoldStore } from '../src/holds/hold-store.js';
import type { CallHoldRecord } from '../src/holds/hold-store.js';
import { holdKeyOf } from '../src/plans/plan-store.js';
import { snapshotRoleConfig } from '../src/roles.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import type { SessionRecord } from '../src/session/record.js';
import { sessionNames } from '../src/session/store.js';
import type { CallerEvidenceRecord } from '../src/state/store.js';
import { createBuildBackend, createWrapBackend } from '../src/backend.js';
import { Server } from '@modelcontextprotocol/server';
import { UpstreamNotSentError } from '../src/transport/upstream-http.js';
import type { ToolDefinition } from '../src/types.js';
import { textOf } from './support/counting-upstream.js';
import { ALICE, BOB, json, key, LEAD, person, ring } from './support/journal-gate.js';
import { answerOf, deployment, keys, POINTS } from './support/session-copies.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });
const HOUR = 3_600_000;
const FOUND: ResponseOutput = { scores: { injection: 0.9, none: 0 }, rulesFired: [{ id: 'd.injection' }] };
const RUNNING = 'was approved and is running';
const HELD = { when: [{ id: 'asked', arg: '/q', op: 'eq', value: 'hold' }], approverRole: 'finance' };
const reached = { id: 'after-customer', session: 'reached', dataClass: 'customer' };
const PAID = { needsPlan: false, effect: 'pay', sideEffects: 'once', dataClasses: ['once'], handlerTimeoutMs: 400, deadLetter: { role: 'finance', overrideRole: 'lead' } };
const RULEBOOK = {
  version: 1, planApproverRole: 'finance', planCaps: {},
  tools: {
    read_crm: { needsPlan: false, effect: 'read', sideEffects: 'none', dataClasses: ['customer'], hold: HELD, handlerTimeoutMs: 400 },
    pay: { needsPlan: false, effect: 'pay', sideEffects: 'once', dataClasses: ['money'], hold: HELD, handlerTimeoutMs: 400, deadLetter: { role: 'finance', overrideRole: 'lead' } },
    send_email: { needsPlan: false, effect: 'send', sideEffects: 'once', hold: { when: [reached], approverRole: 'finance' } },
    post: { needsPlan: false, effect: 'send', sideEffects: 'once', hold: { ...HELD, when: [...HELD.when, reached] } },
    wipe: { needsPlan: false, effect: 'wipe', sideEffects: 'once', hold: HELD, denyIf: [{ id: 'unsure', session: 'unscreened' }] },
    read_mail: { needsPlan: false, effect: 'read', sideEffects: 'none', dataClasses: ['mail'] },
    // Each is refused once the other has run.
    to_press: { needsPlan: false, effect: 'send', sideEffects: 'once', dataClasses: ['press'], hold: HELD, denyIf: [{ id: 'after-legal', session: 'reached', dataClass: 'legal' }] },
    to_legal: { needsPlan: false, effect: 'send', sideEffects: 'once', dataClasses: ['legal'], hold: HELD, denyIf: [{ id: 'after-press', session: 'reached', dataClass: 'press' }] },
    // Each has a rule on the class it reaches itself.
    pay_once: { ...PAID, hold: HELD, denyIf: [{ id: 'one-payment', session: 'reached', dataClass: 'once' }] },
    pay_asked: { ...PAID, hold: { ...HELD, when: [...HELD.when, { id: 'second-payment', session: 'reached', dataClass: 'once' }] } },
  },
} as unknown as Rulebook;
const NAMES = Object.keys(RULEBOOK.tools);
const DEFINITIONS = NAMES.map((name) => ({ name, description: name, inputSchema: { type: 'object', properties: { q: { type: 'string' } } } })) as unknown as readonly ToolDefinition[];
const REQUEST = ring(key('r1'));

/** Calls so far, over all copies: each answer's name in the file's history. */
let asked = 0;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const until = <T>(read: () => T | Promise<T>) => expect.poll(read, { timeout: 30_000, interval: 5 });
function later<T>(): { readonly promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>((r) => (resolve = r)), resolve };
}

interface Options {
  readonly mode?: GateMode;
  /** The response hook; `false`: an engine without one. */
  readonly hook?: false | ((ctx: ResponseContext) => unknown);
  /** What the engine is asked; it answers once a promise that this returns is over. */
  readonly sees?: (ctx: CallContext) => unknown;
  readonly durableWaitTimeoutMs?: number;
}

/** A gate with sessions in use on a copy of the deployment. */
async function gateOn(d: ReturnType<typeof deployment>, { mode = 'enforce', hook = () => FOUND, sees, durableWaitTimeoutMs }: Options = {}) {
  const copy = await d.start({ sessions: false, mode, ...(durableWaitTimeoutMs === undefined ? {} : { durableWaitTimeoutMs }) });
  const roles = snapshotRoleConfig({ agent: { tools: '*' }, finance: { tools: ['read_crm'] }, lead: { tools: ['read_crm'] } }, NAMES, { mode: 'enforce', allowAll: false });
  const rulebook = normaliseRulebook(RULEBOOK, { tools: DEFINITIONS, roles, mode: 'enforce', keys: true, warn: () => undefined });
  const checked: ResponseContext[] = [];
  const lines: string[] = [];
  const answers: ((tool: string) => Promise<CallToolResult> | CallToolResult)[] = [];
  const riskEngine = {
    name: 'detector', version: '1',
    evaluateCall: (ctx: CallContext) => {
      const seen = sees?.(ctx);
      const allow = { outcome: 'allow', rulesFired: [], scores: {} };
      return seen instanceof Promise ? seen.then(() => allow) : allow;
    },
    ...(hook === false ? {} : { evaluateResponse: (ctx: ResponseContext) => (checked.push(ctx), hook(ctx)) }),
  } as unknown as RiskEngine;
  const shared = { contentKey: () => keys.content, principalKey: () => keys.principal, requestKey: () => REQUEST };
  const gate = createGate({
    engine: new MCPackEngine([...DEFINITIONS], { roles }), roles, roleOf: (p) => (p.subject === BOB.subject ? 'finance' : p.subject === LEAD.subject ? 'lead' : 'agent'),
    backend: { call: async (tool) => (answers.shift() ?? (() => answerOf(`${tool} data`)))(tool) },
    toolNames: new Set(NAMES), serverInfo: { name: 'runs', version: '1' }, schemas: new Map(DEFINITIONS.map((t) => [t.name, t.inputSchema as never])),
    rulebook, policyHash: policyHash(rulebook), store: copy.store, ...shared, holdSweepMs: 0, mode, riskEngine,
    sessions: { log: (line) => void lines.push(line) },
  });
  cleanups.push(() => gate.destroy());
  const signal = new AbortController().signal;
  const g = {
    copy, gate, checked, lines,
    /** What the tool answers to the next calls, in order; then `<tool> data`. */
    answers: (...next: typeof answers) => void answers.push(...next),
    call: async (tool: string, args: object = {}, who: Principal = ALICE) => {
      const at = `${tool} ${(asked += 1)}`;
      const result = await gate.callTool(who, tool, args, signal);
      d.keep(at);
      return { at, text: textOf(result), result };
    },
    held: async (tool: string, who: Principal = ALICE, args: object = { q: 'hold' }) => {
      const reply = json((await g.call(tool, args, who)).result);
      expect(reply['status'], JSON.stringify(reply)).toBe('held');
      return reply['hold_id'] as string;
    },
    hold: async (id: string) => (await copy.store.get<CallHoldRecord>(holdKeyOf(keys.content, id), { fresh: true }))!.value,
    status: async (id: string) => (await g.hold(id)).status,
    approve: async (id: string) => gate.approvals.decide(BOB, id, { decision: 'approve', statementDigest: (await g.hold(id)).statementDigest }),
    act: async (id: string, action: object) => {
      const hold = await g.hold(id);
      return gate.approvals.act('reason' in action ? LEAD : BOB, id, { executionId: hold.executions.at(-1)!.id, statementDigest: hold.statementDigest, ...action } as never);
    },
    /** A held call, approved and run to its end. */
    ran: async (tool: string, status: string) => {
      const id = await g.held(tool);
      expect(await g.approve(id)).toMatchObject({ ok: true });
      await until(() => g.status(id)).toBe(status);
      // Until its settlement is on disk too.
      await gate.runsIdle();
      return id;
    },
    sweep: () => createHoldStore({ store: copy.store, ...shared, now: () => d.time.now }).sweep(),
    session: async (who: Principal = ALICE) => (await copy.store.get<SessionRecord>(sessionNames(keys.principal, who.userKey).active.key, { fresh: true }))?.value,
    records: async (phase: string, tool: string) =>
      (await copy.store.readAfter(0, { limit: 1_000_000 })).flatMap((r) => (r.kind === 'evidence' ? [r.record as CallerEvidenceRecord] : [])).filter((r) => r.phase === phase && r.tool === tool),
  };
  return g;
}
const newGate = async (options?: Options) => gateOn(deployment(cleanups), options);

describe("RH-2: a run's answer is checked once, when it will be stored for collection", () => {
  it('a success: before it is sealed, with check 7\'s context and the session of now; its record has what was found; handing it out checks nothing', async () => {
    const answer = answerOf('Ann') as { content: { text: string }[] };
    // The tool's code keeps its answer and changes it while it is checked.
    const g = await newGate({ hook: ({ tool }) => (tool.name === 'read_crm' && (answer.content[0]!.text = 'changed'), FOUND) });
    await g.call('pay');
    g.checked.length = 0;
    g.answers(() => answer as never);
    const id = await g.ran('read_crm', 'completed');
    expect(g.checked).toHaveLength(1);
    const [ctx] = g.checked;
    expect(ctx).toMatchObject({ tool: { name: 'read_crm' }, args: { q: 'hold' }, session: { tools: ['pay', 'read_crm'], dataClasses: ['customer', 'money'], scores: { injection: 0.9 } } });
    expect(ctx!.response.parts[0]).toMatchObject({ text: 'Ann' });
    expect((await g.records('completed', 'read_crm')).at(-1)).toMatchObject({ rulesFired: ['hold.completed', 'd.injection'], scores: { injection: 0.9 } });
    expect((await g.call('read_crm', { hold_id: id })).text).toBe('Ann');
    expect(g.checked).toHaveLength(1);
    const events: string[] = [];
    for await (const [, { value }] of g.copy.store.scan('outbox/')) events.push((value as { type: string }).type);
    expect(events.sort()).toEqual(['hold.completed', 'hold.created', 'hold.decided']);
    expect(g.gate.responseMetrics!()).toEqual({ checked: 2, unscreened: 0, withheldFailed: 0, withheldSlow: 0 });
  });

  it.each([
    ["an error of a tool with side effects: the hold is uncertain", 'pay', () => ({ ...answerOf('no'), isError: true }), 'uncertain', false],
    ["an error of a tool with `sideEffects: 'none'`", 'read_crm', () => ({ ...answerOf('no'), isError: true }), 'failed', true],
    ["one that throws", 'read_crm', () => Promise.reject(new Error('broke')), 'failed', true],
    ['one that was never sent', 'read_crm', () => httpUpstreamFailure('read_crm', new UpstreamNotSentError('unreachable'), false)!, 'failed', false],
    ['no answer in time', 'read_crm', () => new Promise<never>(() => undefined), 'failed', false],
  ] as const)('%s', async (_name, tool, answer, status, checks) => {
    const d = deployment(cleanups);
    const g = await gateOn(d);
    const started = d.time.now;
    g.answers(() => ((d.time.now += 2 * 60_000), answer() as never));
    await g.ran(tool, status);
    expect(g.checked).toHaveLength(checks ? 1 : 0);
    // The tool had joined before it ran; only an answer that can be collected adds anything after that.
    expect(await g.session()).toMatchObject({ tools: [tool], scores: checks ? { injection: 0.9 } : {}, unscreened: {}, lastActivity: checks ? d.time.now : started });
  });

  it.each([
    ['with side effects: checked, and the hold completed', 'pay', 'uncertain', 'completed', 1],
    ["with `sideEffects: 'none'`: its run already failed", 'read_crm', 'failed', 'failed', 0],
  ] as const)('a late answer of a tool %s', async (_name, tool, first, last, times) => {
    const g = await newGate();
    const late = later<CallToolResult>();
    g.answers(() => late.promise);
    const id = await g.ran(tool, first);
    late.resolve(answerOf('late'));
    await until(() => g.status(id)).toBe(last);
    await g.gate.outcomesIdle();
    expect(g.checked).toHaveLength(times);
    expect((await g.session())!.scores).toEqual(times === 1 ? { injection: 0.9 } : {});
  });

  it.each([
    ['settled as done: not checked', { action: 'settle_done' }, 'completed', 0],
    ['settled as not done: a success contradicts it, is checked and stored again', { action: 'settle_not_done', reason: 'looked it up' }, 'completed', 1],
  ] as const)('an answer after an operator %s', async (_name, action, status, times) => {
    const g = await newGate();
    const late = later<CallToolResult>();
    g.answers(() => late.promise);
    const id = await g.ran('pay', 'uncertain');
    expect(await g.act(id, action)).toMatchObject({ ok: true });
    late.resolve(answerOf('paid after all'));
    await g.gate.outcomesIdle();
    expect([await g.status(id), g.checked.length]).toEqual([status, times]);
    expect((await g.call('pay', { hold_id: id })).text.includes('paid after all')).toBe(times === 1);
  });

  it("an operator's run again: its answer is checked, the earlier run's, which comes later, is not", async () => {
    const g = await newGate();
    const first = later<CallToolResult>();
    g.answers(() => first.promise, () => answerOf('second'));
    const id = await g.ran('pay', 'uncertain');
    expect(await g.act(id, { action: 'redispatch' })).toMatchObject({ ok: true, status: 'executing' });
    await until(() => g.status(id)).toBe('completed');
    first.resolve(answerOf('first'));
    await g.gate.outcomesIdle();
    expect(g.checked.map(({ response }) => (response.parts[0] as { text?: string }).text)).toEqual(['second']);
  });

  it('a settlement that loses is made again with what was found: the hook is not asked twice', async () => {
    const d = deployment(cleanups);
    const g = await gateOn(d);
    const other = await gateOn(d);
    let tries = 0;
    g.copy.beforeBatch(async (batch) => {
      if (Object.keys(batch.put).some((k) => k.endsWith('.completed/completed')) && (tries += 1) === 1) await other.call('pay');
    });
    await g.ran('read_crm', 'completed');
    expect([tries, g.checked.length]).toEqual([2, 1]);
    expect(await g.session()).toMatchObject({ tools: ['pay', 'read_crm'], scores: { injection: 0.9 } });
  });

  it('an operator settles the run while its answer is checked: the answer is not stored, and nothing of it joins the session', async () => {
    const found = later<ResponseOutput>();
    const g = await newGate({ hook: () => found.promise });
    const late = later<CallToolResult>();
    g.answers(() => late.promise);
    const id = await g.ran('pay', 'uncertain');
    const before = await g.session();
    late.resolve(answerOf('paid'));
    await until(() => g.checked.length).toBe(1);
    expect(await g.act(id, { action: 'settle_done' })).toMatchObject({ ok: true });
    found.resolve(FOUND);
    await g.gate.outcomesIdle();
    expect(await g.session()).toEqual(before);
    expect((await g.call('pay', { hold_id: id })).text).toContain('no longer kept');
  });

  it('a hook that throws marks the session; one that hangs at shutdown is ended, and the answer is stored all the same', async () => {
    const g = await newGate({ hook: () => { throw new Error('no'); } });
    await g.ran('read_crm', 'completed');
    expect(await g.session()).toMatchObject({ scores: {}, unscreened: { response_error: expect.any(Number) } });
    expect((await g.records('completed', 'read_crm'))[0]!.rulesFired).toEqual(['hold.completed', 'response.error']);
    const h = await newGate({ hook: () => new Promise(() => undefined) });
    const id = await h.held('read_crm');
    await h.approve(id);
    await until(() => h.checked.length).toBe(1);
    h.gate.endChecks();
    // Shutdown waits for this before the journal closes.
    await h.gate.checksSettled();
    expect(await h.records('completed', 'read_crm')).toHaveLength(1);
    expect(await h.status(id)).toBe('completed');
    expect(await h.session()).toMatchObject({ unscreened: { response_timeout: expect.any(Number) } });
  });
});

describe('SS-6: check 7 sees the session as it is at the run', () => {
  it('a worse session that a rule denies ends the hold `rules.deny`', async () => {
    let fails = false;
    const g = await newGate({ hook: () => (fails ? { scores: { x: Number.NaN } } : FOUND) });
    const id = await g.held('wipe');
    fails = true;
    await g.call('read_crm');
    expect(await g.approve(id)).toMatchObject({ ok: true, status: 'refused' });
    expect((await g.records('completed', 'wipe'))[0]!.rulesFired).toEqual(['hold.rules_changed', 'rules.deny']);
  });

  it('another rule than the approver saw ends it `rules.other_hold`; with no rule left it runs', async () => {
    const d = deployment(cleanups);
    const g = await gateOn(d);
    const id = await g.held('post');
    await g.call('read_crm');
    expect(await g.approve(id)).toMatchObject({ ok: true, status: 'refused' });
    expect((await g.records('completed', 'post'))[0]!.rulesFired).toEqual(['hold.rules_changed', 'rules.other_hold']);
    // Held a minute before the session ends, approved after it: a held call is no activity.
    d.time.now += 24 * HOUR;
    const mail = await g.held('send_email', ALICE, {});
    d.time.now += 2 * 60_000;
    expect(await g.approve(mail)).toMatchObject({ ok: true, status: 'executing' });
    await until(() => g.status(mail)).toBe('completed');
    expect(await g.session()).toMatchObject({ tools: ['send_email'], classes: [] });
  });

  it('a session that changes between check 7 and the start makes the run check again', async () => {
    const seen: (readonly string[])[] = [];
    const d = deployment(cleanups);
    const g = await gateOn(d, { sees: (ctx) => seen.push(ctx.session!.tools) });
    const other = await gateOn(d);
    const id = await g.held('post');
    seen.length = 0;
    let once = true;
    g.copy.beforeBatch(async (batch) => {
      if (!once || !Object.keys(batch.put).some((k) => k.endsWith('/authorized'))) return;
      once = false;
      await other.call('read_crm');
    });
    // What it passed at first is not what it is refused for: the other agent has read customer data meanwhile.
    expect(await g.approve(id)).toMatchObject({ ok: true, status: 'refused' });
    expect(seen).toEqual([[], ['read_crm']]);
    expect((await g.records('completed', 'post'))[0]!.rulesFired).toEqual(['hold.rules_changed', 'rules.other_hold']);
  });

  it.each([
    ['denies: the agent\'s next call is refused by it too', 'pay_once', 'rules.deny'],
    ['holds: the agent\'s next call is held for it, and runs once approved', 'pay_asked', 'rules.other_hold'],
  ] as const)("an operator's run again counts what its own first run added; a rule on that %s", async (_name, tool, rule) => {
    const g = await newGate();
    g.answers(() => new Promise<never>(() => undefined));
    const id = await g.ran(tool, 'uncertain');
    expect((await g.session())!.classes).toEqual(['once']);
    expect(await g.act(id, { action: 'redispatch' })).toMatchObject({ ok: true, status: 'uncertain', refusal: 'rules_changed' });
    expect((await g.records('dead_letter', tool)).at(-1)!.rulesFired).toContain(rule);
    // It is the same dead letter still, and can be settled.
    expect(await g.act(id, { action: 'settle_not_done', reason: 'looked it up' })).toMatchObject({ ok: true });
    if (tool === 'pay_asked') return expect(await g.approve(await g.held(tool))).toMatchObject({ ok: true, status: 'executing' });
    await g.call(tool);
    expect((await g.records('denied', tool)).at(-1)!.rulesFired).toEqual(['one-payment']);
  });

  it('two calls at the same moment, each refused after the other: both direct ones run, of two runs on approval one does', async () => {
    let asks = (): Promise<void> | undefined => undefined;
    /** From now on the engine answers once it has been asked about both. */
    const together = (): void => {
      let come = 0;
      const both = later<void>();
      asks = () => ((come += 1) === 2 && both.resolve(), both.promise);
    };
    const g = await newGate({ sees: () => asks() });
    together();
    expect((await Promise.all([g.call('to_press'), g.call('to_legal')])).map(({ text }) => text)).toEqual(['to_press data', 'to_legal data']);
    // Neither runs now that both have.
    for (const tool of ['to_press', 'to_legal']) expect((await g.call(tool)).text).not.toContain('data');

    asks = () => undefined;
    // On two copies: on one, a person's approvals take turns.
    const d = deployment(cleanups);
    const copies = [await gateOn(d, { sees: () => asks() }), await gateOn(d, { sees: () => asks() })] as const;
    const held = [await copies[0].held('to_press'), await copies[1].held('to_legal')] as const;
    together();
    const decided = await Promise.all(copies.map((copy, i) => copy.approve(held[i]!)));
    expect(decided.map((d) => (d as { readonly status?: string }).status).sort()).toEqual(['executing', 'refused']);
  });

  it("a detector that is late for every answer, with 20 of the person's calls in flight, doesn't keep an approval from its run", async () => {
    const d = deployment(cleanups);
    let [busy, asked, answers] = [false, 0, 0];
    let next = later<void>();
    const g = await gateOn(d, {
      hook: () => new Promise(() => undefined),
      // Each check of the approved call outlasts an unchecked answer to a call made since. After five the load ends, and so does this test.
      sees: ({ tool }) => {
        if (!busy || tool.name !== 'post') return undefined;
        asked += 1;
        busy = asked < 5;
        if (!busy) return undefined;
        next = later();
        return next.promise;
      },
    });
    const id = await g.held('post');
    busy = true;
    const calls = Array.from({ length: 20 }, async () => {
      for (let more = true; more; more = busy) {
        const since = asked;
        expect((await g.call('read_mail')).text).toBe('read_mail data');
        answers += 1;
        // Under a minute in all.
        d.time.now += 50;
        if (since === asked) next.resolve();
      }
    });
    await until(() => answers).toBeGreaterThanOrEqual(20);
    expect(await g.approve(id)).toMatchObject({ ok: true, status: 'executing' });
    const attempts = asked;
    busy = false;
    await Promise.all(calls);
    // Attempts, not time: when every answer wrote its mark, each attempt lost to the next one.
    expect(attempts).toBeLessThanOrEqual(3);
  });

  it.each([
    ['one unchecked answer', 0, true],
    ['another one 30 seconds later', 30_000, true],
    ['another one a minute later, which writes nothing', 60_000, false],
    ['another one a ms after that, which writes the mark again', 60_001, true],
  ] as const)('%s: a rule on it still refuses 47:59 after the latest, and no more at 48:01', async (_name, gap, atTwoDays) => {
    let fails = true;
    const d = deployment(cleanups);
    const g = await gateOn(d, { hook: () => (fails ? { scores: { x: Number.NaN } } : FOUND) });
    await g.call('read_mail');
    d.time.now += gap;
    await g.call('read_mail');
    fails = false;
    const latest = d.time.now;
    // The person's checked answers keep the session alive meanwhile.
    for (const hours of [20, 40]) {
      d.time.now = latest + hours * HOUR;
      await g.call('read_mail');
    }
    const refused: boolean[] = [];
    for (const after of [48 * HOUR - 60_000, 48 * HOUR - 1, 48 * HOUR, 48 * HOUR + 60_000]) {
      d.time.now = latest + after;
      refused.push((await g.call('wipe')).text !== 'wipe data');
    }
    expect(refused).toEqual([true, true, atTwoDays, false]);
  });

  it.each([
    ['ends while the run waits for its person\'s turn: nothing starts, and the request is deleted', 1, { ok: false, reason: 'request_deleted' }, 1],
    ['has a ms left then: it runs', 0, { ok: true, status: 'executing' }, 2],
  ] as const)('a dead letter whose retention %s', async (_name, passes, answer, executions) => {
    const d = deployment(cleanups);
    const checked = later<void>();
    let again = false;
    const g = await gateOn(d, { sees: ({ tool }) => void (again && tool.name === 'pay' && checked.resolve()) });
    g.answers(() => new Promise<never>(() => undefined));
    const id = await g.ran('pay', 'uncertain');
    d.time.now = (await g.hold(id)).deadLetterUntil! - 1;
    // The session has all of it, so the settlement that holds the turn doesn't make the run check again.
    await g.call('read_mail');
    const [stopped, goOn] = [later<void>(), later<void>()];
    g.copy.beforeBatch(async (batch) => {
      if (!Object.keys(batch.put).some((k) => k.endsWith('/completed')) || again) return;
      again = true;
      stopped.resolve();
      await goOn.promise;
    });
    const settling = g.call('read_mail');
    await stopped.promise;
    const acting = g.act(id, { action: 'redispatch' });
    await checked.promise;
    // Its checks are over; now it is in line.
    await new Promise((resolve) => setTimeout(resolve, 50));
    d.time.now += passes;
    goOn.resolve();
    expect(await acting).toMatchObject(answer);
    expect((await settling).text).toBe('read_mail data');
    expect((await g.hold(id)).executions).toHaveLength(executions);
  });

  it('one that keeps changing: the approver is asked to try again, nothing ran, and the hold stays pending', async () => {
    const g = await newGate();
    await g.call('read_crm');
    const session = (await g.session())!;
    const id = await g.held('pay');
    let tries = 0;
    g.copy.beforeBatch(async (batch, commit) => {
      if (!Object.keys(batch.put).some((k) => k.endsWith('/authorized'))) return;
      tries += 1;
      await commit({ put: { [sessionNames(keys.principal, ALICE.userKey).active.key]: session } });
    });
    await expect(g.approve(id)).rejects.toThrow('try again');
    expect([tries, await g.status(id), g.checked.length]).toEqual([128, 'pending', 1]);
  });
});

/** A durable wait of the store no real flush comes near, and a delay that no other timer has. */
const HELD_WAIT_MS = 47_001;

/**
 * The store's durable waits, ended by hand. The calls before a stop get all the room a slow runner needs, and a call made
 * while the journal is stopped still waits no time.
 */
function heldWaits(): <T>(call: Promise<T>) => Promise<T> {
  const { setTimeout: set, clearTimeout: clear } = globalThis;
  const running = new Map<unknown, () => void>();
  const spies = [
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const timer = set(fn, ms, ...args);
      if (ms === HELD_WAIT_MS) running.set(timer, () => fn(...args));
      return timer;
    }) as typeof setTimeout),
    vi.spyOn(globalThis, 'clearTimeout').mockImplementation((timer) => {
      running.delete(timer);
      clear(timer as ReturnType<typeof setTimeout>);
    }),
  ];
  cleanups.push(() => spies.forEach((spy) => spy.mockRestore()));
  /** The call's answer, with every durable wait ended until it has one. */
  return async (call) => {
    let over = false;
    void call.finally(() => (over = true)).catch(() => undefined);
    while (!over) {
      for (const [timer, end] of running) (running.delete(timer), clear(timer as ReturnType<typeof setTimeout>), end());
      await new Promise((resolve) => set(resolve, 5));
    }
    return call;
  };
}

describe('SS-4 and SS-5: an approved answer is handed out once it and its session part are on disk', () => {
  for (const point of POINTS) {
    for (const how of ['fail', 'go on'] as const) {
      it(`a check-back during the run's settlement, stopped ${point}, ${how === 'fail' ? 'then a disk error' : 'a stall'}`, async () => {
        const d = deployment(cleanups);
        const atOnce = heldWaits();
        const g = await gateOn(d, { durableWaitTimeoutMs: HELD_WAIT_MS });
        const answer = later<CallToolResult>();
        g.answers(() => answer.promise);
        const id = await g.held('read_crm');
        await g.approve(id);
        const stop = g.copy.stopAt(point);
        answer.resolve(answerOf('Ann'));
        await stop.reached();
        const early = point === 'before the queue' ? undefined : await atOnce(g.call('read_crm', { hold_id: id }));
        if (early !== undefined) expect(early.text).toContain(RUNNING);
        stop.end(how);
        if (how === 'fail' && point !== 'before the queue') {
          expect((await g.call('read_crm', { hold_id: id })).text).not.toBe('Ann');
          await g.copy.close();
          // What a restart may still find has its session part.
          const now = (await d.judge(true)).get('now')!;
          if (now.records.some((r) => r.endsWith('.completed/completed'))) expect(now.session?.scores).toEqual({ injection: 0.9 });
          return;
        }
        if (how === 'fail') return;
        let given = await g.call('read_crm', { hold_id: id });
        while (given.text !== 'Ann') given = await g.call('read_crm', { hold_id: id });
        const file = (await d.judge()).get(given.at)!;
        expect(file.session).toMatchObject({ tools: ['read_crm'], scores: { injection: 0.9 } });
        expect(file.records.filter((r) => /\/(completed|denied)$/.test(r)).map((r) => r.split('/')[1])).toEqual(expect.arrayContaining(['completed', 'denied']));
      });
    }
  }

  it.each(['fail', 'go on'] as const)("the hand-out's own batch, stopped before its flush (%s): the caller is told to ask again", async (how) => {
    const d = deployment(cleanups);
    const atOnce = heldWaits();
    const g = await gateOn(d, { durableWaitTimeoutMs: HELD_WAIT_MS });
    const id = await g.ran('read_crm', 'completed');
    d.time.now += 23 * HOUR;
    const stop = g.copy.stopAt('between append and flush');
    const asking = g.call('read_crm', { hold_id: id });
    await stop.reached();
    if (how === 'fail') stop.end(how);
    expect((await atOnce(asking)).text).toContain(RUNNING);
    if (how === 'fail') return;
    stop.end(how);
    await until(async () => (await g.call('read_crm', { hold_id: id })).text).toBe('read_crm data');
  });

  it('a hand-out that loses to a change of the hold or the session is made again, 64 times at most', async () => {
    const d = deployment(cleanups);
    const g = await gateOn(d);
    const id = await g.ran('read_crm', 'completed');
    d.time.now += 2 * 60_000;
    const session = (await g.session())!;
    const hold = await g.hold(id);
    let left = 2;
    let tries = 0;
    g.copy.beforeBatch(async (batch, commit) => {
      if (!Object.keys(batch.put).some((k) => k.endsWith('/denied'))) return;
      tries += 1;
      if ((left -= 1) >= 0) await commit({ put: tries === 1 ? { [holdKeyOf(keys.content, id)]: hold } : { [d.sessionKey]: session } });
    });
    expect([(await g.call('read_crm', { hold_id: id })).text, tries]).toEqual(['read_crm data', 3]);
    d.time.now += 2 * 60_000;
    [left, tries] = [1_000, 0];
    expect((await g.call('read_crm', { hold_id: id })).text).toContain(RUNNING);
    expect(tries).toBe(64);
  });

  it('a damaged session: nothing starts and nothing is handed out; an answer that needs it is not stored, and one line says so', async () => {
    const d = deployment(cleanups);
    const g = await gateOn(d);
    const kept = await g.ran('read_crm', 'completed');
    const id = await g.held('pay');
    const answer = later<CallToolResult>();
    g.answers(() => answer.promise);
    const running = await g.held('read_crm');
    await g.approve(running);
    const before = (await g.session())!;
    await g.copy.store.commit({ put: { [d.sessionKey]: { v: 0 } } });
    expect(await g.approve(id)).toEqual({ ok: false, reason: 'journal_unavailable' });
    expect(await g.status(id)).toBe('pending');
    expect((await g.call('read_crm', { hold_id: kept })).text).toContain(RUNNING);
    answer.resolve(answerOf('Ann'));
    await g.gate.outcomesIdle();
    expect(await g.status(running)).toBe('executing');
    expect(g.lines.filter((line) => line.includes("can't be read"))).toHaveLength(1);
    d.time.now += 60_000;
    await g.sweep();
    expect(await g.status(running)).toBe('uncertain');
    await g.copy.store.commit({ put: { [d.sessionKey]: before } });
    expect((await g.call('read_crm', { hold_id: kept })).text).toBe('read_crm data');
  });
});

describe('SS-3: the session outlives every stored answer, with and without the hook', () => {
  it.each([[undefined], [false]] as const)('the hook: %s', async (hook) => {
    const d = deployment(cleanups);
    const g = await gateOn(d, hook === undefined ? {} : { hook });
    const late = later<CallToolResult>();
    g.answers(() => late.promise);
    const id = await g.ran('pay', 'uncertain');
    // The start's join is long over when the answer comes and is stored after all.
    d.time.now += 30 * HOUR;
    await g.act(id, { action: 'settle_not_done', reason: 'looked it up' });
    late.resolve(answerOf('paid'));
    await until(() => g.status(id)).toBe('completed');
    expect((await g.hold(id)).resultUntil).toBe(d.time.now + 24 * HOUR);
    // Its last instant: the session is still there, and the hand-out makes it last another day.
    d.time.now += 24 * HOUR - 1;
    expect((await g.session())!.lastActivity).toBe(d.time.now + 1 - 24 * HOUR);
    const given = await g.call('pay', { hold_id: id });
    expect(given.text).toBe('paid');
    expect((await d.judge()).get(given.at)!.session).toMatchObject({ tools: ['pay'], classes: ['money'], lastActivity: d.time.now, scores: hook === undefined ? { injection: 0.9 } : {} });
  });

  it('a check-back that hands out nothing is no activity', async () => {
    const d = deployment(cleanups);
    const g = await gateOn(d);
    await g.call('read_crm');
    const before = await g.session();
    const id = await g.held('pay');
    d.time.now += HOUR;
    expect(json((await g.call('pay', { hold_id: id })).result)['status']).toBe('held');
    expect(await g.session()).toEqual(before);
  });
});

describe('a check-back that says a pending hold expired', () => {
  it('waits for its own record, is made again when the hold moves, and is no activity: it hands out no answer of the tool', async () => {
    const d = deployment(cleanups);
    const g = await gateOn(d);
    await g.call('read_crm');
    const before = (await g.copy.store.get(d.sessionKey, { fresh: true }))!;
    const id = await g.held('pay');
    d.time.now = (await g.hold(id)).expiresAt;
    const hold = await g.hold(id);
    let tries = 0;
    g.copy.beforeBatch(async (batch, commit) => {
      if (!Object.keys(batch.put).some((k) => k.endsWith('/denied'))) return;
      if ((tries += 1) === 1) await commit({ put: { [holdKeyOf(keys.content, id)]: hold } });
    });
    const told = await g.call('pay', { hold_id: id });
    expect([json(told.result)['status'], tries]).toEqual(['expired', 2]);
    expect(await g.copy.store.get(d.sessionKey, { fresh: true })).toEqual(before);
    // Another agent of the person keeps changing the session: that has no part in it.
    g.copy.beforeBatch((batch, commit) => (Object.keys(batch.put).some((k) => k.endsWith('/denied')) ? commit({ put: { [d.sessionKey]: before.value } }) : undefined));
    expect(json((await g.call('pay', { hold_id: id })).result)['status']).toBe('expired');
  });
});

describe('XA: agent A reads, agent B sends', () => {
  const agentB = (userKey: string) => person('agent-b', { userKey });

  it.each(['enforce', 'watch'] as const)('XA-1: one person, no hook, %s: caught, and so is a harmless email', async (mode) => {
    const g = await newGate({ mode, hook: false });
    const b = agentB(ALICE.userKey);
    expect((await g.call('send_email', {}, b)).text).toBe('send_email data');
    await g.call('read_crm', {}, ALICE);
    const sent = [await g.call('send_email', { q: 'Ann, ann@example.com' }, b), await g.call('send_email', { q: 'lunch?' }, b)];
    if (mode === 'enforce') return expect(sent.map(({ result }) => json(result)['status'])).toEqual(['held', 'held']);
    expect(sent.map(({ text }) => text)).toEqual(['send_email data', 'send_email data']);
    expect((await g.records('authorized', 'send_email')).map((r) => [r.wouldBe, r.rulesFired])).toEqual([
      [undefined, []], ...sent.map(() => [{ outcome: 'hold', stage: 'rules' }, ['after-customer']]),
    ]);
  });

  it('XA-2: two persons: NOT caught, the stated gap', async () => {
    const g = await newGate({ hook: false });
    await g.call('read_crm', {}, ALICE);
    expect((await g.call('send_email', { q: 'Ann, ann@example.com' }, agentB(BOB.userKey))).text).toBe('send_email data');
  });
});

describe("a run's answer that JSON can't hold: the caller gets the invalid result, and the person the mark", () => {
  const odd = () => ({ content: [], structuredContent: { n: 1n } });
  const ctx = () => ({ toolName: 'pay', signal: new AbortController().signal }) as never;
  /** What an own handler's backend, and a wrap backend, make of a result with a `BigInt`. */
  const own = () => createBuildBackend([{ name: 'pay', inputSchema: { type: 'object' }, handler: odd }]).backend.call('pay', {}, ctx());
  const wrap = async () => {
    const server = new Server({ name: 'w', version: '1' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/list', () => ({ tools: [{ name: 'pay', inputSchema: { type: 'object' as const } }] }));
    server.setRequestHandler('tools/call', (() => odd()) as never);
    const { backend } = await createWrapBackend(server);
    cleanups.push(() => backend.close?.());
    return backend.call('pay', {}, ctx());
  };
  const BACKENDS = [['own handler', own], ['wrapped server', wrap]] as const;

  /** The same run with `answer`: what the hook saw, the person's marks, the records' rules and the hold. */
  async function run(tool: 'read_crm' | 'pay', answer: () => unknown, late: boolean) {
    const g = await newGate();
    const release = later<void>();
    g.answers(async () => (late && (await release.promise), (await answer()) as CallToolResult));
    const id = await g.ran(tool, late && tool === 'pay' ? 'uncertain' : 'failed');
    release.resolve();
    await g.gate.outcomesIdle();
    await g.gate.runsIdle();
    const records = [...(await g.records('completed', tool)), ...(await g.records('uncertain', tool))];
    return {
      checked: g.checked.map(({ response }) => response.parts.length),
      unscreened: Object.keys((await g.session())!.unscreened),
      rules: records.map(({ rulesFired }) => rulesFired),
      status: await g.status(id),
    };
  }
  const refused = () => ({ content: [{ type: 'text', text: 'Tool "pay" failed: the tool returned an invalid result' }], isError: true });

  it.each(BACKENDS)('%s, on time: the hook is not run, and the person and the record have the mark', async (_name, uncopiable) => {
    const found = await run('read_crm', uncopiable, false);
    expect(found).toMatchObject({ checked: [], unscreened: ['response_error'], status: 'failed' });
    expect(found.rules.flat()).toContain('response.error');
    // A failure that was the tool's own text is checked, as before.
    expect(await run('read_crm', refused, false)).toMatchObject({ checked: [1], unscreened: [] });
  });

  it.each(BACKENDS.flatMap(([name, backend]) => (['pay', 'read_crm'] as const).map((tool) => [name, tool, backend] as const)))('%s, after the timeout (%s): no check, as for any late failure', async (_name, tool, uncopiable) => {
    const found = await run(tool, uncopiable, true);
    expect(found).toEqual(await run(tool, refused, true));
    expect(found.checked).toEqual([]);
  });
});
