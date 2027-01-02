/**
 * Plans over time (ADR-003 §3, FL-2; ADR-001 §4.6): the sweep closes a plan that has expired, and the next compaction
 * drops it. What refers to the plan, or answers about it, stays as it was. Two processes at once: sweep-review.multi.ts.
 */
import { statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { CallContext, Decision, RiskEngine } from '../src/contracts.js';
import type { CallHoldRecord } from '../src/holds/hold-store.js';
import { JOURNAL_FILE } from '../src/journal/file-store.js';
import type { FileStateStore } from '../src/journal/file-store.js';
import { PLAN_HINT_TEXTS } from '../src/pipeline/refusals.js';
import { SWEEP_PLANS, sweepPlans } from '../src/plans/over-time.js';
import type { PlanRecord } from '../src/plans/plan-store.js';
import { DEFAULT_ADMISSION } from '../src/rulebook/types.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { SESSION_BATCH } from '../src/session/over-time.js';
import { createMemoryStateStore } from '../src/state/memory-store.js';
import type { CommitBatch, CommitResult, StateStore } from '../src/state/store.js';
import { textOf } from './support/counting-upstream.js';
import { ALICE, BOB, journalHome, json, key, lockTable, OPS, ring, RULEBOOK, startGate, T0 } from './support/journal-gate.js';
import type { GateKeys, JournalGate, JournalHome, StartGateOptions } from './support/journal-gate.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const keys: GateKeys = { content: ring(key('c1')), principal: ring(key('p1')), request: ring(key('r1')) };

/** As much of a plan as the sweep reads, and a field it must keep. */
const plan = (id: string, expiresAt: number, status: PlanRecord['status'] = 'approved') => ({ v: 2, id, status, expiresAt, goal: `goal of ${id}` });
const put = (entries: Readonly<Record<string, unknown>>): CommitBatch => ({ put: entries });
async function plansOf(store: StateStore): Promise<PlanRecord[]> {
  const plans: PlanRecord[] = [];
  for await (const [, { value }] of store.scan('plan/')) plans.push(value as PlanRecord);
  return plans;
}
const statuses = async (store: StateStore): Promise<Record<string, string>> => Object.fromEntries((await plansOf(store)).map(({ id, status }) => [id, status]));

/** `store`, noting each batch and letting `answer` decide instead of it. */
function watched(store: StateStore, answer: (batch: CommitBatch, n: number) => Promise<CommitResult | undefined> | CommitResult | undefined = () => undefined) {
  const batches: CommitBatch[] = [];
  const commit = async (batch: CommitBatch): Promise<CommitResult> => (await answer(batch, batches.push(batch))) ?? store.commit(batch);
  return { store: { ...store, commit } as StateStore, batches, sizes: () => batches.map((batch) => Object.keys(batch.put).length) };
}

describe('the sweep closes expired plans', () => {
  it('only those that have expired, to the ms, whatever they waited for; the rest of the record stays', async () => {
    const store = createMemoryStateStore();
    const before = { 'plan/a': plan('a', T0), 'plan/b': plan('b', T0 + 1), 'plan/c': plan('c', T0, 'pending'), 'plan/d': plan('d', T0 - DAY, 'closed'), 'plan/odd': { v: 2, id: 'odd' } };
    await store.commit(put(before));
    const closed = (await store.get('plan/d'))!.version;
    await sweepPlans(store, { now: T0 });
    expect(await plansOf(store)).toEqual([{ ...before['plan/a'], status: 'closed' }, before['plan/b'], { ...before['plan/c'], status: 'closed' }, before['plan/d'], before['plan/odd']]);
    expect((await store.get('plan/d'))!.version).toBe(closed);
  });

  it(`${SESSION_BATCH} a batch and ${SWEEP_PLANS} a sweep; the next sweep goes on`, async () => {
    const memory = createMemoryStateStore();
    await memory.commit(put(Object.fromEntries(Array.from({ length: SWEEP_PLANS + 70 }, (_, i) => [`plan/${i}`, plan(`${i}`, T0)]))));
    const { store, sizes } = watched(memory);
    await sweepPlans(store, { now: T0 });
    expect(sizes()).toEqual(Array.from({ length: SWEEP_PLANS / SESSION_BATCH }, () => SESSION_BATCH));
    await sweepPlans(store, { now: T0 });
    expect(sizes().slice(SWEEP_PLANS / SESSION_BATCH)).toEqual([64, 6]);
    expect((await plansOf(memory)).every(({ status }) => status === 'closed')).toBe(true);
  });

  it('one that changed after it was read, or that the journal will not take, stays and holds up no other', async () => {
    for (const how of ['changed', 'record_invalid'] as const) {
      const memory = createMemoryStateStore();
      await memory.commit(put(Object.fromEntries(['a', 'b', 'c'].map((id) => [`plan/${id}`, plan(id, T0)]))));
      const { store, sizes } = watched(memory, async (batch, n) => {
        if (how === 'record_invalid') return 'plan/b' in batch.put ? { ok: false, conflict: how } : undefined;
        if (n === 1) await memory.commit(put({ 'plan/b': { ...plan('b', T0), used: { x: { calls: 1, measure: 1 } } } }));
        return undefined;
      });
      await sweepPlans(store, { now: T0 });
      expect([how, sizes(), await statuses(memory)]).toEqual([how, [3, 1, 1, 1], { a: 'closed', b: 'approved', c: 'closed' }]);
    }
  });

  it("every batch carries the duty's fence; a copy that lost the duty closes nothing more, and the duty is told", async () => {
    const memory = createMemoryStateStore();
    await memory.commit(put({ 'duty/sweep': 1, ...Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`plan/${i}`, plan(`${i}`, T0)])) }));
    const fence = { 'duty/sweep': (await memory.get('duty/sweep'))!.version };
    const refused: unknown[] = [];
    const { store, batches, sizes } = watched(memory, async (_batch, n) => {
      if (n === 2) await memory.commit(put({ 'duty/sweep': 2 }));
      return undefined;
    });
    await sweepPlans(store, { now: T0, fence: () => fence, fenceRefused: (f) => refused.push(f) });
    expect([sizes(), refused]).toEqual([[64, 6], [fence]]);
    expect(batches.every((batch) => batch.expect!['duty/sweep'] === fence['duty/sweep'])).toBe(true);
    expect((await plansOf(memory)).filter(({ status }) => status === 'closed')).toHaveLength(64);
    await sweepPlans(store, { now: T0, fence: () => null });
    expect(batches).toHaveLength(2);
  });

  it('not one that a hold still shows: its plan hold, a run, a dead letter; a finished call keeps none', async () => {
    const store = createMemoryStateStore();
    const hold = (kind: string, status: string, planId: string | null) => ({ kind, status, planId });
    const ids = ['planHold', 'running', 'letter', 'done', 'none'];
    await store.commit(put(Object.fromEntries(ids.map((id) => [`plan/${id}`, plan(id, T0)]))));
    await store.commit(put({ 'hold/1': hold('plan', 'approved', 'planHold'), 'hold/2': hold('call', 'executing', 'running'), 'hold/3': hold('call', 'uncertain', 'letter'), 'hold/4': hold('call', 'completed', 'done'), 'hold/5': hold('call', 'executing', null) }));
    await sweepPlans(store, { now: T0 });
    expect(await statuses(store)).toEqual({ planHold: 'approved', running: 'approved', letter: 'approved', done: 'closed', none: 'closed' });
    await store.commit(put({ 'hold/1': null, 'hold/2': hold('call', 'completed', 'running'), 'hold/3': null }));
    await sweepPlans(store, { now: T0 });
    expect(Object.values(await statuses(store))).toEqual(ids.map(() => 'closed'));
  });

  it('plans that a hold still shows take none of the room of one sweep', async () => {
    const store = createMemoryStateStore();
    // The shown ones come first in the order of the keys.
    const shown = Array.from({ length: SWEEP_PLANS }, (_, i) => `a${i}`);
    await store.commit(put(Object.fromEntries(shown.map((id) => [`plan/${id}`, plan(id, T0)]))));
    await store.commit(put(Object.fromEntries(shown.map((id) => [`hold/${id}`, { kind: 'plan', status: 'approved', planId: id }]))));
    await store.commit(put({ 'plan/b': plan('b', T0) }));
    await sweepPlans(store, { now: T0 });
    expect((await statuses(store))['b']).toBe('closed');
  });

  it('not one whose run starts on another copy, a little behind, while the sweep reads: the start charges the plan', async () => {
    const memory = createMemoryStateStore();
    await memory.commit(put({ 'plan/a': plan('a', T0), 'hold/1': { kind: 'call', status: 'pending', planId: 'a' } }));
    for (const during of ['plan/', 'hold/']) {
      await memory.commit(put({ 'plan/a': plan('a', T0), 'hold/1': { kind: 'call', status: 'pending', planId: 'a' } }));
      const scan: StateStore['scan'] = async function* (prefix, options) {
        const entries = [];
        for await (const entry of memory.scan(prefix, options)) entries.push(entry);
        yield* entries;
        if (prefix === during) await memory.commit(put({ 'plan/a': { ...plan('a', T0), used: { x: { calls: 1, measure: 1 } } }, 'hold/1': { kind: 'call', status: 'executing', planId: 'a' } }));
      };
      await sweepPlans({ ...memory, scan }, { now: T0 });
      expect([during, await statuses(memory)]).toEqual([during, { a: 'approved' }]);
    }
  });
});

// ─── Through the gate, on a real journal ─────────────────────────────────────

const homes: JournalHome[] = [];
const open: JournalGate[] = [];
afterEach(async () => {
  for (const gate of open.splice(0)) await gate.crash();
});
afterAll(async () => {
  for (const home of homes) await rm(home.root, { recursive: true, force: true });
});
async function newHome(): Promise<JournalHome> {
  const home = await journalHome('mcpack-po-');
  homes.push(home);
  return home;
}
async function start(home: JournalHome, options: Partial<StartGateOptions> = {}): Promise<JournalGate> {
  const gate = await startGate(home, { keys, ...options });
  open.push(gate);
  return gate;
}
const stop = async (gate: JournalGate): Promise<void> => {
  open.splice(open.indexOf(gate), 1);
  await gate.crash();
};

/** Compact, with everything acknowledged by the sink, so that no kept file waits. */
async function compact(store: FileStateStore): Promise<void> {
  expect(await store.commit(put({ 'test/flushed': store.clock.now() }))).toEqual({ ok: true });
  let last = { evidenceSeq: 0, seq: 0 };
  for (const record of await store.readAfter(0, { limit: 1_000_000 })) if (record.kind === 'evidence') last = record.record;
  await store.commit(put({ 'mcpack/sink': { v: 0, evidenceSeq: last.evidenceSeq, seq: last.seq } }));
  expect(await store.compact({ eventsFloor: Number.MAX_SAFE_INTEGER, checkpoints: false, anchoredSeq: null, fence: {} })).toMatchObject({ done: true });
}

const plain = (text: string): string => text.replace(/ \(decision dec_[A-Za-z0-9_-]+\)$/, '');
/** What a refund under `handle` answers, and the rules on its record. */
async function refund(g: JournalGate, handle: string, amount = 5): Promise<{ readonly text: string; readonly rules: readonly string[] | undefined }> {
  const before = (await g.store.readAfter(0, { limit: 1_000_000 })).length;
  const text = plain(textOf(await g.call(ALICE, 'issue_refund', { invoice_id: 'inv-1', amount, plan_handle: handle })));
  await g.store.commit(put({ 'test/flushed': before }));
  const records = (await g.store.readAfter(0, { limit: 1_000_000 })).slice(before).flatMap((r) => (r.kind === 'evidence' ? [r.record as unknown as Record<string, unknown>] : []));
  return { text, rules: records.find((r) => r['tool'] === 'issue_refund' && (r['phase'] === 'denied' || r['phase'] === 'authorized'))?.['rulesFired'] as readonly string[] | undefined };
}
const declare = async (g: JournalGate, more: object = {}): Promise<Record<string, unknown>> => json(await g.call(ALICE, 'declare_intent', { goal: 'run it', tools: ['issue_refund'], ...more }));
const ABOVE = { limits: { issue_refund: { max_calls: 500 } } };
/** A refund may run for ten minutes. */
const SLOW = { ...RULEBOOK, tools: { ...RULEBOOK.tools, issue_refund: { ...RULEBOOK.tools['issue_refund'], handlerTimeoutMs: 10 * MINUTE } } } as Rulebook;
const EXPIRED = { text: PLAN_HINT_TEXTS.expired, rules: ['plan.expired'] };
const GONE = { text: PLAN_HINT_TEXTS.invalid, rules: ['plan.unknown'] };

describe('an ended plan leaves the journal', () => {
  it('FL-2: a day of expired plans is closed at the next sweep and gone after the next compaction, and the journal stops growing with them', async () => {
    const g = await start(await newHome());
    const sizes: number[] = [];
    for (let day = 0; day < 3; day += 1) {
      for (let i = 0; i < 40; i += 1) {
        await g.planHandle();
        g.advance(36 * MINUTE);
      }
      g.advance(HOUR);
      expect((await plansOf(g.store)).filter(({ status }) => status === 'approved')).toHaveLength(40);
      await g.sweep();
      expect((await plansOf(g.store)).filter(({ status }) => status === 'approved')).toHaveLength(0);
      await compact(g.store);
      expect(await plansOf(g.store)).toEqual([]);
      sizes.push(statSync(join(g.home.dir, JOURNAL_FILE)).size);
    }
    expect(Math.abs(sizes[2]! - sizes[0]!)).toBeLessThan(500);
  });

  it('its handle answers "expired" from its expiry until the compaction, then as an unknown one; a denied plan "not valid" until it expires', async () => {
    const g = await start(await newHome());
    const handle = await g.planHandle();
    const denied = await declare(g, ABOVE);
    await g.decide(BOB, denied.hold_id as string, 'deny');
    expect((await refund(g, handle)).text).toBe('done issue_refund');
    expect(await refund(g, denied.plan_handle as string)).toEqual({ text: PLAN_HINT_TEXTS.invalid, rules: ['plan.other_principal_or_closed'] });
    g.advance(HOUR);
    for (const sweep of [false, true]) {
      if (sweep) await g.sweep();
      expect(await refund(g, handle)).toEqual(EXPIRED);
      expect(await refund(g, denied.plan_handle as string)).toEqual(EXPIRED);
    }
    await compact(g.store);
    expect(await refund(g, handle)).toEqual(GONE);
    expect(await refund(g, denied.plan_handle as string)).toEqual(GONE);
    expect(g.calls).toHaveLength(1);
  });

  it("an approved plan hold's view shows its plan until the sweep deletes the hold, a day after the plan's expiry; then the plan goes too", async () => {
    const g = await start(await newHome());
    const held = await declare(g, ABOVE);
    const id = held.hold_id as string;
    await g.decide(BOB, id);
    g.advance(HOUR);
    await g.sweep();
    await compact(g.store);
    expect(await g.gate.approvals.get(BOB, id)).toMatchObject({ status: 'approved', plan: { limits: { issue_refund: { calls: 500 } } }, agentStatement: 'run it' });
    expect(await refund(g, held.plan_handle as string)).toEqual(EXPIRED);
    g.advance(DAY);
    await g.sweep();
    expect(await g.gate.approvals.get(BOB, id)).toBeUndefined();
    await compact(g.store);
    expect(await plansOf(g.store)).toEqual([]);
  });

  it("a run under way when its plan expires, whose copy then dies, becomes a dead letter with its plan and statement; the plan goes once it is settled", async () => {
    const home = await newHome();
    let g = await start(home, { rulebook: SLOW });
    const handle = (await declare(g, { expires_in_seconds: 60 })).plan_handle as string;
    const id = await g.held('issue_refund', { invoice_id: 'inv-7', amount: 12_345, plan_handle: handle });
    g.advance(MINUTE - 1);
    g.hang('issue_refund');
    expect(await g.decide(BOB, id)).toMatchObject({ ok: true });
    g.advance(1);
    await g.sweep();
    await compact(g.store);
    expect((await g.record(id))!.status).toBe('executing');
    await stop(g);
    g = await start(home, { rulebook: SLOW });
    g.advance(HOUR);
    await g.sweep();
    await compact(g.store);
    expect((await g.record(id))!.status).toBe('uncertain');
    const { items } = await g.gate.approvals.deadLetters(OPS);
    expect(items).toMatchObject([{ holdId: id, statement: { planScope: { tools: ['issue_refund'] } }, plan: { used: { issue_refund: { calls: 1, measure: 12_345 } } } }]);
    expect(await g.act(OPS, id, { action: 'settle_done' })).toMatchObject({ ok: true });
    await g.sweep();
    await compact(g.store);
    expect(await plansOf(g.store)).toEqual([]);
  });

  it('a call still running when its plan is closed and dropped gets its answer, and its settlement brings no plan back', async () => {
    const g = await start(await newHome(), { rulebook: SLOW });
    const handle = (await declare(g, { expires_in_seconds: 60 })).plan_handle as string;
    g.hang('issue_refund');
    const answer = g.call(ALICE, 'issue_refund', { invoice_id: 'inv-1', amount: 5, plan_handle: handle });
    await vi.waitFor(() => expect(g.calls).toHaveLength(1), { timeout: 30_000 });
    g.advance(MINUTE);
    await g.sweep();
    await compact(g.store);
    expect(await plansOf(g.store)).toEqual([]);
    g.release();
    expect(textOf(await answer)).toBe('done issue_refund');
    expect(await plansOf(g.store)).toEqual([]);
  });

  it("the gate's own sweep closes a plan at its expiry, and not a ms before", async () => {
    const g = await start(await newHome(), { holdSweepMs: 10 });
    await declare(g, { expires_in_seconds: 60 });
    g.advance(MINUTE - 1);
    // One sweep may have been under way when the clock moved: wait for the second.
    const { sweeps } = g.gate.holdMetrics();
    await vi.waitFor(() => expect(g.gate.holdMetrics().sweeps).toBeGreaterThan(sweeps + 1), { timeout: 30_000 });
    expect((await plansOf(g.store)).map(({ status }) => status)).toEqual(['approved']);
    g.advance(1);
    await vi.waitFor(async () => expect((await plansOf(g.store)).map(({ status }) => status)).toEqual(['closed']), { timeout: 30_000 });
    expect(g.gate.holdMetrics().errors).toBe(0);
  });

  it('a held call waits with its plan: a sweep a ms before the expiry leaves both, and the approval runs it; at the expiry the hold has expired', async () => {
    const g = await start(await newHome());
    const handle = (await declare(g, { expires_in_seconds: 60 })).plan_handle as string;
    const [run, late] = [await g.held('issue_refund', { invoice_id: 'inv-1', amount: 20_000, plan_handle: handle }), await g.held('issue_refund', { invoice_id: 'inv-2', amount: 20_000, plan_handle: handle })];
    g.advance(MINUTE - 1);
    await g.sweep();
    expect(await g.decide(BOB, run)).toMatchObject({ ok: true });
    await g.settled();
    expect(g.calls).toHaveLength(1);
    g.advance(1);
    await g.sweep();
    expect(await g.decide(BOB, late)).toMatchObject({ ok: false });
    await compact(g.store);
    expect(await g.decide(BOB, late)).toMatchObject({ ok: false });
    expect(((await g.record(late)) as CallHoldRecord).status).toBe('expired');
    expect(g.calls).toHaveLength(1);
  });

  it("the limits count by expiry, not by the record: a person's open plans until they expire, and the unused-plans alert after the plans are gone", async () => {
    const g = await start(await newHome(), { rulebook: { ...RULEBOOK, admission: { ...DEFAULT_ADMISSION, openPlans: 10 } } as Rulebook });
    for (let i = 0; i < 10; i += 1) await declare(g, { expires_in_seconds: 60 });
    g.advance(MINUTE - 1);
    await g.sweep();
    expect(textOf(await g.call(ALICE, 'declare_intent', { goal: 'one more', tools: ['issue_refund'] }))).toContain('Plan denied');
    g.advance(1);
    await g.sweep();
    await compact(g.store);
    expect(await plansOf(g.store)).toEqual([]);
    expect(g.gate.planMetrics().unusedBursts).toBe(0);
    expect((await declare(g)).status).toBe('approved');
    expect(g.gate.planMetrics()).toMatchObject({ unusedBursts: 1, refusals: { 'plan.open_limit': 1 } });
  });

  it('a watch copy closes its plans too, and its records name the same rule before and after', async () => {
    const g = await start(await newHome(), { mode: 'watch' });
    const fine = (await declare(g, { expires_in_seconds: 60 })).plan_handle as string;
    const above = (await declare(g, { ...ABOVE, expires_in_seconds: 60 })).plan_handle as string;
    g.advance(MINUTE);
    for (const sweep of [false, true]) {
      if (sweep) await g.sweep();
      expect((await refund(g, fine)).rules).toEqual(['plan.expired']);
      expect((await refund(g, above)).rules).toEqual(['plan.pending']);
    }
    expect((await plansOf(g.store)).map(({ status }) => status)).toEqual(['closed', 'closed']);
    await compact(g.store);
    expect((await refund(g, fine)).rules).toEqual(['plan.unknown']);
  });
});

describe('two copies at the moment a plan expires', () => {
  /** An engine that allows every call, after `during`. */
  function engine(during: () => Promise<void>): RiskEngine {
    const allow = ({ decisionId, policyHash }: Pick<CallContext, 'decisionId' | 'policyHash'>): Decision => ({ outcome: 'allow', decisionId, policyHash, engine: { name: 'during', version: '1' }, scores: {}, rulesFired: [] });
    return {
      name: 'during',
      version: '1',
      evaluateCall: async (ctx) => {
        await during();
        return allow(ctx);
      },
      evaluatePlan: async (ctx) => allow(ctx),
    };
  }
  async function copies(during: () => Promise<void> = async () => undefined) {
    const home = await newHome();
    const locks = lockTable();
    const behind: JournalHome = { ...home, clock: { t: T0 } };
    const sweeping = await start(home, { store: { locks: locks.provider() }, riskEngine: engine(async () => undefined) });
    const calling = await start(behind, { store: { locks: locks.provider() }, riskEngine: engine(during) });
    return { sweeping, calling };
  }

  it('the sweep closes it between the check of a call and its reservation: the call is refused as expired, and nothing runs', async () => {
    let between: () => Promise<void> = async () => undefined;
    const { sweeping, calling } = await copies(() => between());
    const handle = await calling.planHandle();
    sweeping.advance(HOUR);
    calling.advance(HOUR - 1_000);
    between = () => sweeping.sweep().then(() => undefined);
    expect(await refund(calling, handle)).toEqual(EXPIRED);
    expect(calling.calls).toEqual([]);
    expect(await plansOf(sweeping.store)).toMatchObject([{ status: 'closed', used: { issue_refund: { calls: 0 } } }]);
  });

  it('a call reserves first: it runs, its charge stays, and the plan is closed by the next sweep', async () => {
    const { sweeping, calling } = await copies();
    const handle = await calling.planHandle();
    sweeping.advance(HOUR);
    calling.advance(HOUR - 1_000);
    const scan: StateStore['scan'] = async function* (prefix, options) {
      yield* sweeping.store.scan(prefix, options);
      if (prefix === 'plan/') expect((await refund(calling, handle)).text).toBe('done issue_refund');
    };
    await sweepPlans({ ...sweeping.store, scan } as StateStore, { now: sweeping.store.clock.now() });
    const used = { issue_refund: { calls: 1, measure: 5 } };
    await sweeping.store.catchUp();
    expect(await plansOf(sweeping.store)).toMatchObject([{ status: 'approved', used }]);
    await sweeping.sweep();
    expect(await plansOf(sweeping.store)).toMatchObject([{ status: 'closed', used }]);
    expect(calling.calls).toHaveLength(1);
  });
});
