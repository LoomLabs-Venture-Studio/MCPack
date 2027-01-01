/**
 * The agent's check-back, stage 3 (ADR-003 §5.5; 18-10): CB-1, CB-2, CB-4,
 * CB-5, CB-6, H-2, H-7 and the status table. A check-back only reads: it
 * never runs, forwards or reserves anything. MT-7 (21A-24a): the stored result
 * is returned with its `_meta` filtered (contracts draft 3.7). Time is a hand-moved gate clock;
 * nothing waits on a timer.
 */
import { describe, expect, it, vi } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { StrictSchema } from '../src/canonical.js';
import type { Principal } from '../src/contracts.js';
import { encodeRequestState } from '../src/crypto/request-state.js';
import { createHoldAdmission } from '../src/holds/admit.js';
import { createCheckBack, HOLD_TEXTS } from '../src/holds/check-back.js';
import { holdIdOfState } from '../src/holds/mrtr.js';
import { createHoldStore } from '../src/holds/hold-store.js';
import type { CallHoldRecord, HoldStore } from '../src/holds/hold-store.js';
import { GENERIC_REFUSAL_TEXT, PLAN_HINT_TEXTS } from '../src/pipeline/refusals.js';
import { createPipeline, reservedArgumentOf } from '../src/pipeline/stages.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { policyHash } from '../src/rulebook/validate.js';
import { countingUpstream, quotaFixture, testRing, textOf } from './support/counting-upstream.js';
import type { QuotaFixture } from './support/counting-upstream.js';
import { testPrincipal } from './support/gate-harness.js';

const ALICE = testPrincipal({ subject: 'person-a' });
const BOB = testPrincipal({ subject: 'person-b' });

const SCHEMAS: Record<string, StrictSchema> = {
  push: {
    type: 'object',
    properties: { repo: { type: 'string' }, branch: { type: 'string' }, force: { type: 'boolean' } },
    required: ['repo', 'branch'],
  },
  export_report: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
  free: { type: 'object', properties: { q: { type: 'string' } } },
};

const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    push: {
      needsPlan: true,
      effect: 'git push',
      target: { arg: ['/repo', '/branch'], canonicalise: ['trim', 'casefold'], pattern: ['^[a-z0-9._-]+/[a-z0-9._-]+$', '^[a-z0-9._/-]+$'] },
      hold: { when: [{ id: 'push.force', arg: '/force', op: 'eq', value: true }], approverRole: 'lead' },
    },
    export_report: { needsPlan: true, effect: 'export data', hold: { approvalThreshold: 0, approverRole: 'lead' } },
    free: { needsPlan: false },
  },
  planApproverRole: 'lead',
  planCaps: { '*': { tools: { push: { calls: 50 }, export_report: { calls: 50 } }, maxExpiresInSeconds: 7200 } },
};

const PUSH = { repo: 'org/app', branch: 'feature', force: true };
const DEC = / \(decision dec_[A-Za-z0-9_-]{22}\)$/;
const DEC_ANY = /dec_[A-Za-z0-9_-]{22}/g;
const plain = (text: string): string => text.replace(DEC, '');
const body = (result: CallToolResult | { result: CallToolResult }): Record<string, string> =>
  JSON.parse(textOf(result as CallToolResult)) as Record<string, string>;

interface Fixture extends QuotaFixture {
  readonly holdStore: HoldStore;
  readonly checkBack: ReturnType<typeof createCheckBack>;
  plan(principal: Principal, tools: string[], extra?: Record<string, unknown>): Promise<string>;
  hold(principal: Principal, plan: string, args?: Record<string, unknown>): Promise<string>;
  setHold(holdId: string, patch: Partial<CallHoldRecord>): Promise<void>;
  complete(holdId: string, result: CallToolResult): Promise<void>;
}

function fixture(): Fixture {
  let admit!: ReturnType<typeof createHoldAdmission>;
  let checkBack!: ReturnType<typeof createCheckBack>;
  const f = quotaFixture({
    schemas: SCHEMAS,
    rulebook: RULEBOOK,
    hooks: { admitHold: (call, decision) => admit(call, decision), checkBack: (input) => checkBack(input) },
  });
  const content = testRing();
  const request = testRing();
  const holdStore = createHoldStore({ store: f.store, contentKey: () => content, requestKey: () => request, now: () => f.now() });
  admit = createHoldAdmission(holdStore, { rulebook: f.rulebook, policyHash: policyHash(f.rulebook) });
  checkBack = createCheckBack(holdStore);
  const setHold = async (holdId: string, patch: Partial<CallHoldRecord>): Promise<void> => {
    const h = (await holdStore.read(holdId))!;
    const ok = await f.store.commit({ expect: { [h.key]: h.version }, put: { [h.key]: { ...h.record, ...patch } } });
    expect(ok.ok).toBe(true);
  };
  return Object.assign(f, {
    holdStore,
    checkBack,
    async plan(principal: Principal, tools: string[], extra: Record<string, unknown> = {}) {
      const reply = await f.declare(principal, { goal: 'g', tools, ...extra });
      expect(reply.status).toBe('approved');
      return reply.plan_handle as string;
    },
    async hold(principal: Principal, plan: string, args: Record<string, unknown> = PUSH) {
      const out = await f.call(principal, 'push', { ...args, plan_handle: plan });
      expect(out.stage).toBe(8);
      return body(out.result).hold_id!;
    },
    setHold,
    async complete(holdId: string, result: CallToolResult) {
      await setHold(holdId, { status: 'executing' });
      expect(await holdStore.recordResult({ holdId, result, status: 'completed', decisionId: 'dec_run' })).toBe(true);
    },
  });
}

/** Plan usage of every plan, to show nothing was reserved. */
const usage = async (f: Fixture): Promise<number[]> => {
  const out: number[] = [];
  for await (const [, entry] of f.memory.scan('plan/')) {
    const used = (entry.value as { used: Record<string, { calls: number }> }).used;
    for (const tool of Object.keys(used)) out.push(used[tool]!.calls);
  }
  return out;
};

describe('check-back (stage 3)', () => {
  it('CB-1: pending gives HeldResult again; after completion the stored result, the same on 10 repeats, with one effect in total', async () => {
    const f = fixture();
    const plan = await f.plan(ALICE, ['push']);
    const id = await f.hold(ALICE, plan);
    const again = await f.call(ALICE, 'push', { hold_id: id });
    expect(again).toMatchObject({ stage: 3 });
    const held = body(again.result);
    expect(held).toMatchObject({ status: 'held', hold_id: id });
    expect(held.message).toContain(`hold_id argument set to ${id}`);
    expect(held.message.endsWith(`(decision ${held.decision})`)).toBe(true);

    // Approved and running: the fixed text, still HeldResult.
    await f.setHold(id, { status: 'executing' });
    const running = body((await f.call(ALICE, 'push', { hold_id: id })).result);
    expect(running.status).toBe('held');
    expect(plain(running.message!)).toBe(HOLD_TEXTS.running);

    // The run (18-11 does this): one dispatch, then the result is stored.
    const staged = f.upstream.received.length;
    const result = await f.upstream.dispatch({ tool: 'push', canonicalArgs: '{}', operationId: 'op-run' } as never, new AbortController().signal);
    await f.setHold(id, { status: 'pending' });
    await f.complete(id, result);
    const answers = await Promise.all(Array.from({ length: 10 }, () => f.call(ALICE, 'push', { hold_id: id })));
    for (const answer of answers) expect(answer.result).toEqual(result);
    expect(f.upstream.effects).toHaveLength(1);
    expect(f.upstream.received.length - staged).toBe(1);
    expect(await usage(f)).toEqual([0]);
  });

  it('CB-2: a check-back from another principal gets the same answer, on the same path, as an unknown hold', async () => {
    const f = fixture();
    const plan = await f.plan(ALICE, ['push']);
    const id = await f.hold(ALICE, plan);
    const get = vi.spyOn(f.store, 'get');
    const foreign = await f.call(BOB, 'push', { hold_id: id });
    const foreignReads = get.mock.calls.length;
    get.mockClear();
    const unknown = await f.call(BOB, 'push', { hold_id: 'hold_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' });
    const unknownReads = get.mock.calls.length;
    get.mockClear();
    const garbage = await f.call(BOB, 'push', { hold_id: 'not-a-hold' });
    expect(get.mock.calls.length).toBe(unknownReads);
    expect(foreignReads).toBe(unknownReads);
    for (const out of [foreign, unknown, garbage]) {
      expect(out.stage).toBe(3);
      expect(plain(textOf(out))).toBe(GENERIC_REFUSAL_TEXT);
      expect(out.result.isError).toBe(true);
    }
    expect(JSON.stringify(foreign.result).replace(DEC_ANY, 'D')).toBe(JSON.stringify(unknown.result).replace(DEC_ANY, 'D'));
    // Another OAuth client of the same person is another principal for a hold, too.
    expect(plain(textOf(await f.call(testPrincipal({ subject: 'person-a', clientId: 'other' }), 'push', { hold_id: id })))).toBe(GENERIC_REFUSAL_TEXT);
  });

  it('H-2: a check-back with a missing, garbage or other plan\'s plan_handle never runs and never reserves', async () => {
    const f = fixture();
    const a = await f.plan(ALICE, ['push']);
    const b = await f.plan(ALICE, ['push']);
    const bobPlan = await f.plan(BOB, ['push']);
    const id = await f.hold(ALICE, a);
    for (const extra of [{}, { plan_handle: 'pln_garbage' }, { plan_handle: b }, { plan_handle: bobPlan }, { plan_handle: a }]) {
      const out = await f.call(ALICE, 'push', { hold_id: id, ...extra });
      expect(out.stage).toBe(3);
      expect(body(out.result)).toMatchObject({ status: 'held', hold_id: id });
    }
    // Also once completed: the stored result, still nothing run or reserved.
    await f.complete(id, { content: [{ type: 'text', text: 'stored' }] });
    expect(textOf(await f.call(ALICE, 'push', { hold_id: id, plan_handle: b }))).toBe('stored');
    expect(f.upstream.received).toHaveLength(0);
    expect(await usage(f)).toEqual([0, 0, 0]);
    expect((await f.holdStore.read(id))!.record.planId).not.toBeNull();
  });

  it('H-7: a check-back with modified arguments, or with another hold\'s ID, is refused like an unknown hold; nothing runs', async () => {
    const f = fixture();
    const plan = await f.plan(ALICE, ['push', 'export_report']);
    const id = await f.hold(ALICE, plan);
    const other = body((await f.call(ALICE, 'export_report', { name: 'r', plan_handle: plan })).result).hold_id!;
    // The same arguments (in any key order, with the target's own spelling) are accepted; a required one may be left out.
    expect(body((await f.call(ALICE, 'push', { force: true, branch: 'feature', repo: 'org/app', hold_id: id })).result).hold_id).toBe(id);
    for (const args of [
      { ...PUSH, force: false, hold_id: id },
      { repo: 'org/app', hold_id: id },
      { ...PUSH, extra: 1, hold_id: id },
      { ...PUSH, nested: { constructor: 1 }, hold_id: id },
      { hold_id: other },
      { hold_id: 42 },
    ]) {
      const out = await f.call(ALICE, 'push', args);
      expect(out.stage).toBe(3);
      expect(plain(textOf(out))).toBe(GENERIC_REFUSAL_TEXT);
    }
    // The other hold answers on its own tool.
    expect(body((await f.call(ALICE, 'export_report', { hold_id: other })).result).hold_id).toBe(other);
    // A plan hold's ID is not a call hold.
    const held = await f.declare(ALICE, { goal: 'g', tools: ['push'], limits: { push: { max_calls: 500 } } });
    expect(held.status).toBe('held');
    expect(plain(textOf(await f.call(ALICE, 'push', { hold_id: held.hold_id })))).toBe(GENERIC_REFUSAL_TEXT);
    expect(f.upstream.received).toHaveLength(0);
  });

  it('CB-4: after the result retention period only the status, from the tombstone; after the tombstone\'s end the unknown-hold answer', async () => {
    const f = fixture();
    const plan = await f.plan(ALICE, ['push'], { expires_in_seconds: 3600 });
    const id = await f.hold(ALICE, plan);
    await f.complete(id, { content: [{ type: 'text', text: 'stored' }] });
    expect(textOf(await f.call(ALICE, 'push', { hold_id: id }))).toBe('stored');
    f.advance(24 * 3600 * 1000);
    const status = body((await f.call(ALICE, 'push', { hold_id: id })).result);
    expect(status).toMatchObject({ status: 'completed', hold_id: id });
    expect(plain(status.message!)).toBe(HOLD_TEXTS.completed);
    // The sweep deletes the result; the tombstone answers the same.
    expect((await f.holdStore.sweep()).results).toBe(1);
    expect(body((await f.call(ALICE, 'push', { hold_id: id })).result).status).toBe('completed');
    // The tombstone lasts until the plan's expiry plus 24 h.
    f.advance(3600 * 1000);
    expect(plain(textOf(await f.call(ALICE, 'push', { hold_id: id })))).toBe(GENERIC_REFUSAL_TEXT);
  });

  it('CB-5: a requestState is bound to its principal: another principal\'s genuine state gets the unknown-hold answer; a check-back through it only reads', async () => {
    const f = fixture();
    const plan = await f.plan(ALICE, ['push']);
    const id = await f.hold(ALICE, plan);
    const ring = testRing();
    const state = encodeRequestState(ring, id, ALICE, { now: f.now() });
    const input = { decisionId: 'dec_AAAAAAAAAAAAAAAAAAAAAA', role: 'agent', tool: 'push' };
    // As the gate does it (18-17): the state decoded on the gate clock, then the check-back with that hold ID.
    const viaState = (s: string, principal: typeof ALICE) =>
      f.checkBack({ ...input, principal, holdId: holdIdOfState(ring, s, principal, f.now()) });
    expect(body(await viaState(state, ALICE))).toMatchObject({ status: 'held', hold_id: id });
    const foreign = await viaState(encodeRequestState(ring, id, BOB, { now: f.now() }), ALICE);
    expect(plain(textOf(foreign))).toBe(GENERIC_REFUSAL_TEXT);
    const stolen = await viaState(state, BOB);
    expect(plain(textOf(stolen))).toBe(GENERIC_REFUSAL_TEXT);
    // One bit of the MAC, flipped in its bytes: certain to differ, whatever the MAC is.
    const cut = state.lastIndexOf('.') + 1;
    const mac = Buffer.from(state.slice(cut), 'base64url');
    mac[mac.length - 1]! ^= 1;
    const tampered = state.slice(0, cut) + mac.toString('base64url');
    expect(Buffer.from(tampered.slice(cut), 'base64url')).not.toEqual(Buffer.from(state.slice(cut), 'base64url'));
    expect(plain(textOf(await viaState(tampered, ALICE)))).toBe(GENERIC_REFUSAL_TEXT);
    expect(f.upstream.received).toHaveLength(0);
  });

  it('CB-6: hold_id on a tool that needs no plan gets the unknown-hold answer and forwards nothing; a hold made while the tool was gated still answers', async () => {
    const f = fixture();
    const out = await f.call(ALICE, 'free', { q: 'x', hold_id: 'hold_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' });
    expect(out.stage).toBe(3);
    expect(plain(textOf(out))).toBe(GENERIC_REFUSAL_TEXT);
    // plan_handle on such a tool is stripped and never reaches the upstream.
    await f.call(ALICE, 'free', { q: 'x', plan_handle: 'pln_x' });
    expect(f.upstream.received.map((c) => c.canonicalArgs)).toEqual(['{"q":"x"}']);

    // The hold was made while push was gated; push now has no rulebook entry: the check-back still answers its status.
    const plan = await f.plan(ALICE, ['push']);
    const id = await f.hold(ALICE, plan);
    const ungated = countingUpstream();
    const pipeline = createPipeline({
      mode: 'enforce',
      schemas: new Map(Object.entries(SCHEMAS)),
      isVisible: () => true,
      hooks: { checkBack: (input) => f.checkBack(input) },
      dispatch: (call, signal) => ungated.dispatch(call, signal),
    });
    const later = await pipeline({ decisionId: 'dec_AAAAAAAAAAAAAAAAAAAAAA', principal: ALICE, role: 'agent', tool: 'push', args: { hold_id: id }, now: f.now(), signal: new AbortController().signal });
    expect(body(later.result)).toMatchObject({ status: 'held', hold_id: id });
    expect(ungated.received).toHaveLength(0);
    // An ungated tool whose schema declares either reserved name stops startup.
    expect(reservedArgumentOf({ properties: { hold_id: {} } })).toBe('hold_id');
    expect(reservedArgumentOf({ properties: { plan_handle: {} } })).toBe('plan_handle');
  });

  it('MT-7 (21A-24a): a stored result is returned with its _meta filtered, one sealed before the change included; what is stored is unchanged; a stored error too', async () => {
    const f = fixture();
    const id = await f.hold(ALICE, await f.plan(ALICE, ['push']));
    // Sealed as the tool answered it, which is what a hold completed before Phase 21 holds.
    const stored: CallToolResult = {
      content: [
        { type: 'text', text: 'pushed', _meta: { 'mcp/www_authenticate': 'Bearer realm="x"', 'example.com/k': 'part' } },
        { type: 'resource', resource: { uri: 'file:///log.txt', text: 'log', _meta: { 'mcpack/execution-id': 'exe_x', www_authenticate: 'y', keep: 1 } } },
      ],
      structuredContent: { 'mcp/www_authenticate': 'the tool\'s data' },
      _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'upstream', version: '1' }, 'x/WWW-Authenticate': 'z', 'example.com/region': 'eu' },
    };
    await f.complete(id, stored);
    const filtered: CallToolResult = {
      content: [
        { type: 'text', text: 'pushed', _meta: { 'example.com/k': 'part' } },
        { type: 'resource', resource: { uri: 'file:///log.txt', text: 'log', _meta: { keep: 1 } } },
      ],
      structuredContent: { 'mcp/www_authenticate': 'the tool\'s data' },
      _meta: { 'example.com/region': 'eu' },
    };
    for (let i = 0; i < 3; i += 1) {
      const out = await f.call(ALICE, 'push', { hold_id: id });
      expect(out.stage).toBe(3);
      expect(out.result).toEqual(filtered);
    }
    expect(await f.holdStore.readResult(id, (await f.holdStore.read(id))!)).toEqual(stored);

    expect(f.upstream.received).toHaveLength(0);

    // A stored error answers the same way, on another tool's hold (its own fixture: one run's decision per store).
    const g = fixture();
    const other = body((await g.call(ALICE, 'export_report', { name: 'r', plan_handle: await g.plan(ALICE, ['export_report']) })).result).hold_id!;
    await g.complete(other, { content: [{ type: 'text', text: 'export failed' }], isError: true, _meta: { 'mcp/related': 1, ok: true } });
    expect((await g.call(ALICE, 'export_report', { hold_id: other })).result).toEqual({ content: [{ type: 'text', text: 'export failed' }], isError: true, _meta: { ok: true } });
  });

  it('the status table: every final status has its fixed answer, and a pending hold past its expiry reads as expired before the sweep', async () => {
    const f = fixture();
    const plan = await f.plan(ALICE, ['push']);
    const ask = async (args: Record<string, unknown>, patch: Partial<CallHoldRecord>): Promise<CallToolResult> => {
      const id = await f.hold(ALICE, plan, args);
      await f.setHold(id, patch);
      return (await f.call(ALICE, 'push', { hold_id: id })).result;
    };
    const status = (r: CallToolResult): [string, string] => {
      const b = body(r);
      return [b.status!, plain(b.message!)];
    };
    let n = 0;
    const next = (): Record<string, unknown> => ({ ...PUSH, branch: `b${(n += 1)}` });
    expect(status(await ask(next(), { status: 'uncertain' }))).toEqual(['uncertain', HOLD_TEXTS.uncertain]);
    expect(status(await ask(next(), { status: 'not_done' }))).toEqual(['not_done', HOLD_TEXTS.not_done]);
    expect(status(await ask(next(), { status: 'denied' }))).toEqual(['denied', HOLD_TEXTS.denied]);
    expect(status(await ask(next(), { status: 'expired' }))).toEqual(['expired', HOLD_TEXTS.expired]);
    expect(status(await ask(next(), { status: 'closed' }))).toEqual(['closed', HOLD_TEXTS.expired]);
    expect(status(await ask(next(), { status: 'failed', resultUntil: 0 }))).toEqual(['failed', HOLD_TEXTS.failed]);
    expect(status(await ask(next(), { status: 'completed' }))).toEqual(['completed', HOLD_TEXTS.completed]);
    expect(status(await ask(next(), { status: 'refused', refusal: 'rules_changed' }))).toEqual(['refused', HOLD_TEXTS.rules_changed]);
    expect(status(await ask(next(), { status: 'refused', refusal: 'plan_expired' }))).toEqual(['refused', PLAN_HINT_TEXTS.expired]);
    expect(status(await ask(next(), { status: 'refused', refusal: 'policy_changed' }))).toEqual(['refused', PLAN_HINT_TEXTS.expired]);
    expect(status(await ask(next(), { status: 'refused', refusal: 'over_limits' }))).toEqual(['refused', PLAN_HINT_TEXTS.over_limits]);
    for (const refusal of ['tool_not_available', 'request_unreadable', 'caller_inactive'] as const) {
      expect(plain(textOf(await ask(next(), { status: 'refused', refusal })))).toBe(GENERIC_REFUSAL_TEXT);
    }
    expect(plain(textOf(await ask(next(), { status: 'refused' })))).toBe(GENERIC_REFUSAL_TEXT);
    // A pending hold past its expiry, before the sweep, reads as expired; nothing changes in the store.
    const id = await f.hold(ALICE, plan, next());
    const before = (await f.holdStore.read(id))!.version;
    f.advance(2 * 3600 * 1000);
    expect(status((await f.call(ALICE, 'push', { hold_id: id })).result)).toEqual(['expired', HOLD_TEXTS.expired]);
    expect((await f.holdStore.read(id))!.version).toBe(before);
    // Statuses are JSON text results, never errors; no answer contains the idempotency key or a value beyond the hold's own.
    expect(f.upstream.received).toHaveLength(0);
  });
});
