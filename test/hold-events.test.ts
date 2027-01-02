/**
 * Hold events (ADR-004 decision 11; ADR-001 §4.7 item 8; D-18-05, D-18-08;
 * 18-14): the delivery duty over the outbox, scoped subscribers, the signed
 * webhook and the receiver-side check. EV-1 and EV-2 (red team RT-25).
 *
 * EV-1 runs once on a real gate (call holds and multi-role plan holds in two
 * tenants) and once over hold records written straight into the memory store,
 * where fake timers stand in for the ten-minute stall. EV-2 posts to a local
 * `node:http` receiver on 127.0.0.1 and moves the receiver's clock by hand.
 * Nothing sleeps.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import type { StrictSchema } from '../src/canonical.js';
import type { Principal } from '../src/contracts.js';
import { MCPackEngine } from '../src/core.js';
import { CURSOR_PREFIX, createHoldEventDelivery, HOLD_EVENT_DEFAULTS, outboxRetention, parseHoldEvent } from '../src/events/delivery.js';
import type { HoldEventDelivery, HoldEventDeliveryOptions, HoldEventSubscriber } from '../src/events/delivery.js';
import { DEFAULT_TOLERANCE_SECONDS, verifyHoldWebhook } from '../src/events/verify.js';
import type { VerifyHoldWebhookResult } from '../src/events/verify.js';
import { HOLD_WEBHOOK_HEADERS, holdWebhookSignature, webhookSubscriber } from '../src/events/webhook.js';
import { createGate } from '../src/gate.js';
import type { Gate } from '../src/gate.js';
import * as publicApi from '../src/index.js';
import type { KeyRing, LoadedKeyRing } from '../src/keys/provider.js';
import { holdKeyOf, planHoldEvent } from '../src/plans/plan-store.js';
import { snapshotRoleConfig } from '../src/roles.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { normaliseRulebook, policyHash } from '../src/rulebook/validate.js';
import { createGateClock, createMemoryStateStore } from '../src/state/memory-store.js';
import type { MemoryStateStore } from '../src/state/memory-store.js';
import { buildHoldEvent, OUTBOX_PREFIX, withRecords } from '../src/state/records.js';
import type { HoldEvent, HoldEventType, HoldStatus, StateStore } from '../src/state/store.js';
import { testRing, textOf } from './support/counting-upstream.js';
import { testPrincipal } from './support/gate-harness.js';

const T0 = Date.UTC(2026, 11, 8, 9);
const T1 = 'corp/t1';
const T2 = 'corp/t2';
/** The keys every delivered event carries: ADR-004's minimal payload, and a plan hold's roles. */
const EVENT_KEYS = ['approverRole', 'at', 'eventId', 'holdId', 'kind', 'seq', 'status', 'type', 'v'];

/** Drain the in-memory work: everything the duty does without a timer is chained microtasks. */
const flush = async (): Promise<void> => {
  for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

const deliveries: HoldEventDelivery[] = [];
const gates: Gate[] = [];
const engines: MCPackEngine[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const d of deliveries.splice(0)) await d.stop();
  for (const gate of gates.splice(0)) gate.destroy();
  for (const engine of engines.splice(0)) engine.destroy();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  vi.useRealTimers();
});

const deliver = (store: StateStore, subs: readonly HoldEventSubscriber[], options: HoldEventDeliveryOptions): HoldEventDelivery => {
  const d = createHoldEventDelivery(store, subs, options);
  deliveries.push(d);
  return d;
};

// ─── Subscribers that record what they get ──────────────────────────────────────

interface Behaviour {
  /** While true, a delivery hangs until its signal aborts. */
  readonly stall?: () => boolean;
  /** The acknowledgement to answer; default the highest seq delivered. */
  readonly ack?: (delivery: { readonly events: readonly HoldEvent[]; readonly missed: number }) => unknown;
}

function recorder(name: string, scope: HoldEventSubscriber['scope'], behaviour: Behaviour = {}) {
  const deliveries: { readonly events: readonly HoldEvent[]; readonly missed: number; readonly at: number }[] = [];
  const attempts: { readonly at: number; readonly signal: AbortSignal }[] = [];
  const sub: HoldEventSubscriber = {
    name,
    scope,
    deliver(delivery, signal) {
      attempts.push({ at: Date.now(), signal });
      if (behaviour.stall?.() === true) {
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
      }
      deliveries.push({ ...delivery, at: Date.now() });
      const ack = behaviour.ack?.(delivery) ?? Math.max(0, ...delivery.events.map((e) => e.seq));
      return Promise.resolve({ ackedThroughSeq: ack as number });
    },
  };
  return {
    sub,
    deliveries,
    attempts,
    events: () => deliveries.flatMap((d) => d.events),
    holds: () => deliveries.flatMap((d) => d.events.map((e) => e.holdId)),
  };
}

// ─── Hold records and events written straight into a memory store ───────────────

interface EmitInput {
  readonly holdId: string;
  readonly approverRole?: string;
  readonly kind?: 'call' | 'plan';
  readonly type?: HoldEventType;
  readonly status?: HoldStatus;
  /** A plan hold's roles, on the record and the event. */
  readonly approverRoles?: readonly string[];
  readonly alsoApprovedBy?: readonly string[];
  /** The hold's tenant; null for none. Default T1. */
  readonly tenant?: string | null;
  readonly tool?: string;
  /** More record fields. */
  readonly record?: Record<string, unknown>;
  /** Write the event without a hold record. */
  readonly noRecord?: boolean;
}

function synthetic(wrap?: (memory: MemoryStateStore) => StateStore) {
  let t = T0;
  const memory = createMemoryStateStore({ clock: createGateClock({ wall: () => t }) });
  const store = wrap === undefined ? memory : wrap(memory);
  const ring = testRing();
  let n = 0;
  const parts = async (input: EmitInput) => {
    const kind = input.kind ?? 'call';
    const approverRole = input.approverRole ?? 'finance';
    const key = holdKeyOf(ring, input.holdId);
    const existing = await memory.get(key);
    const record = {
      kind,
      tool: input.tool ?? (kind === 'plan' ? 'declare_intent' : 'issue_refund'),
      status: input.status ?? 'pending',
      approverRole,
      ...(kind === 'plan' ? (input.approverRoles === undefined ? {} : { approverRoles: input.approverRoles }) : { alsoApprovedBy: input.alsoApprovedBy ?? [] }),
      ...(input.tenant === null ? {} : { tenant: input.tenant ?? T1 }),
      ...input.record,
    };
    n += 1;
    const base = {
      eventId: `evt_${String(n).padStart(4, '0')}`,
      type: input.type ?? 'hold.created',
      holdId: input.holdId,
      status: input.status ?? 'pending',
      approverRole,
      at: t,
    };
    const event = kind === 'plan' ? planHoldEvent(base, input.approverRoles ?? [approverRole]) : buildHoldEvent({ ...base, kind });
    return { key, version: existing?.version ?? 0, record, event };
  };
  const h = {
    memory,
    store,
    ring,
    content: (): LoadedKeyRing => ring,
    now: () => t,
    advance(ms: number) {
      t += ms;
    },
    /** One batch: the hold record (unless `noRecord`) and its event. */
    async emit(input: EmitInput): Promise<HoldEvent> {
      return (await h.batch([input]))[0]!;
    },
    /** One batch with several holds' records and events (they share a seq). */
    async batch(inputs: readonly EmitInput[]): Promise<HoldEvent[]> {
      const expected: Record<string, number> = {};
      const put: Record<string, unknown> = {};
      const events: HoldEvent[] = [];
      for (const input of inputs) {
        const p = await parts(input);
        if (input.noRecord !== true) {
          expected[p.key] = p.version;
          put[p.key] = p.record;
        }
        events.push(p.event);
      }
      const done = await memory.commit(withRecords({ expect: expected, put }, { events }));
      expect(done).toEqual({ ok: true });
      return events;
    },
  };
  return h;
}

const fromMemory = (memory: MemoryStateStore) => ({
  durability: memory.durability,
  sharing: memory.sharing,
  open: () => memory.open(),
  getMany: memory.getMany,
  get: <T>(k: string, o?: { readonly fresh?: boolean }) => memory.get<T>(k, o),
  commit: (b: Parameters<StateStore['commit']>[0], o?: { readonly durable?: boolean }) => memory.commit(b, o),
  scan: (p: string, o?: { readonly limit?: number }) => memory.scan(p, o),
  close: () => memory.close(),
});

// ─── A real gate: call holds and multi-role plan holds in two tenants ───────────

const ISS = 'https://issuer.example.com';
const person = (subject: string, tenant: string): Principal =>
  testPrincipal({ kind: 'verified', issuer: ISS, subject, clientId: `${subject}-app`, tenant });
/** ALICE (t1) and ERIN (t2) are agents; BOB approves for finance in t1. */
const ALICE = person('person-a', T1);
const ERIN = person('person-e', T2);
const BOB = person('person-b', T1);

const SCHEMAS: Record<string, StrictSchema> = {
  issue_refund: {
    type: 'object',
    properties: { invoice_id: { type: 'string' }, amount: { type: 'integer', minimum: 0 } },
    required: ['invoice_id', 'amount'],
  },
  export_customers: { type: 'object', properties: { segment: { type: 'string' } }, required: ['segment'] },
};
const NAMES = Object.keys(SCHEMAS);

const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    issue_refund: {
      needsPlan: true,
      effect: 'refund',
      measure: { arg: '/amount', unit: 'USD cents' },
      target: { arg: '/invoice_id', canonicalise: ['trim', 'casefold'], pattern: '^inv-[0-9]+$' },
      hold: { approvalThreshold: 10_000, approverRole: 'finance', alsoApprovedBy: ['controller'] },
      sideEffects: 'once',
      handlerTimeoutMs: 1000,
    },
    export_customers: {
      needsPlan: true,
      effect: 'export data',
      hold: { approvalThreshold: 0, approverRole: 'lead' },
      sideEffects: 'none',
      handlerTimeoutMs: 1000,
    },
  },
  planApproverRole: 'lead',
  planCaps: {
    '*': {
      tools: { issue_refund: { calls: 20, measure: 1_000_000 }, export_customers: { calls: 20 } },
      maxExpiresInSeconds: 7 * 86_400,
    },
  },
};

const ROLES = {
  agent: { tools: ['issue_refund', 'export_customers'] },
  finance: { tools: ['issue_refund'] },
  lead: { tools: [] },
  controller: { tools: [] },
};

type Json = Record<string, unknown>;
const json = (result: CallToolResult): Json => JSON.parse(textOf(result)) as Json;

function gateFixture() {
  const tools: BuildToolDefinition[] = NAMES.map((name) => ({
    name,
    inputSchema: SCHEMAS[name] as BuildToolDefinition['inputSchema'],
    handler: () => `done ${name}`,
  }));
  const { backend, toolDefinitions } = createBuildBackend(tools);
  const roles = snapshotRoleConfig(ROLES, NAMES, { mode: 'enforce', allowAll: false });
  const rb = normaliseRulebook(RULEBOOK, { tools: toolDefinitions, roles, mode: 'enforce', keys: true, warn: () => undefined });
  const engine = new MCPackEngine(toolDefinitions, { roles });
  engines.push(engine);
  const t = T0;
  const memory = createMemoryStateStore({ clock: createGateClock({ wall: () => t }) });
  const content = testRing();
  const request = testRing();
  const roleMap: Record<string, string> = { 'person-a': 'agent', 'person-e': 'agent', 'person-b': 'finance' };
  const gate = createGate({
    mode: 'enforce',
    engine,
    roles,
    roleOf: (p) => roleMap[p.subject],
    backend,
    toolNames: new Set(NAMES),
    serverInfo: { name: 'hold-events-test', version: '0.0.0' },
    schemas: new Map(Object.entries(SCHEMAS)),
    rulebook: rb,
    policyHash: policyHash(rb),
    store: memory,
    contentKey: () => content,
    requestKey: () => request,
    holdSweepMs: 0,
  });
  gates.push(gate);
  const signal = new AbortController().signal;
  const declare = async (principal: Principal, tools: readonly string[], extra: Json = {}): Promise<Json> =>
    json(await gate.callTool(principal, 'declare_intent', { goal: 'refund a customer', tools, ...extra }, signal));
  return {
    gate,
    memory,
    content,
    now: () => t,
    /** A held refund: a plan within the caps, then a call over the approval threshold. */
    async callHold(principal: Principal, invoice: string): Promise<string> {
      const plan = await declare(principal, ['issue_refund']);
      expect(plan.status).toBe('approved');
      const reply = json(
        await gate.callTool(principal, 'issue_refund', { invoice_id: invoice, amount: 20_000, plan_handle: plan.plan_handle }, signal),
      );
      expect(reply.status).toBe('held');
      return reply.hold_id as string;
    },
    /** A plan over the caps for two tools with different approver roles: finance and lead (D-18-42). */
    async planHold(principal: Principal): Promise<string> {
      const reply = await declare(principal, ['issue_refund', 'export_customers'], {
        limits: { issue_refund: { max_calls: 25 }, export_customers: { max_calls: 25 } },
      });
      expect(reply.status).toBe('held');
      return reply.hold_id as string;
    },
    async approve(approver: Principal, holdId: string) {
      const found = await memory.get<{ statementDigest: `sha384:${string}` }>(holdKeyOf(content, holdId));
      return gate.approvals.decide(approver, holdId, { decision: 'approve', statementDigest: found!.value.statementDigest });
    },
  };
}

// ─── EV-1 ───────────────────────────────────────────────────────────────────────

describe('hold events reach only the subscribers whose scope covers the hold (EV-1)', () => {
  it('EV-1: on a real gate, subscribers in two tenants each receive only events for holds in their own tenant and roles: a call hold\'s approver and alsoApprovedBy roles, every role of a plan hold (D-18-42)', async () => {
    const f = gateFixture();
    const financeT1 = recorder('finance t1', { tenant: T1, roles: ['finance'] });
    const leadT1 = recorder('lead t1', { tenant: T1, roles: ['lead'] });
    const controllerT1 = recorder('controller t1', { tenant: T1, roles: ['controller'] });
    const leadT2 = recorder('lead t2', { tenant: T2, roles: ['lead'] });
    const financeT2 = recorder('finance t2', { tenant: T2, roles: ['finance', 'controller'] });
    const subs = [financeT1, leadT1, controllerT1, leadT2, financeT2];
    const delivery = deliver(f.memory, subs.map((s) => s.sub), { contentKey: () => f.content, now: f.now });

    const aliceCall = await f.callHold(ALICE, 'inv-1');
    const alicePlan = await f.planHold(ALICE);
    const erinCall = await f.callHold(ERIN, 'inv-2');
    const erinPlan = await f.planHold(ERIN);
    await delivery.start();
    await flush();

    expect(financeT1.holds()).toEqual([aliceCall, alicePlan]);
    // The plan hold's first role is finance; lead hears about it through approverRoles.
    expect(leadT1.holds()).toEqual([alicePlan]);
    expect(controllerT1.holds()).toEqual([aliceCall]);
    expect(leadT2.holds()).toEqual([erinPlan]);
    expect(financeT2.holds()).toEqual([erinCall, erinPlan]);
    const plan = leadT1.events()[0]!;
    expect(plan).toMatchObject({ type: 'hold.created', kind: 'plan', status: 'pending', approverRole: 'finance', approverRoles: ['finance', 'lead'] });
    expect(Object.keys(plan).sort()).toEqual([...EVENT_KEYS, 'approverRoles'].sort());
    expect(Object.keys(financeT1.events()[0]!).sort()).toEqual(EVENT_KEYS);

    // seq is the store version of the batch that wrote the event, so each subscriber's events are in seq order.
    for (const [key, entry] of await scanAll(f.memory, OUTBOX_PREFIX)) {
      const seq = subs.flatMap((s) => s.events()).find((e) => `${OUTBOX_PREFIX}${e.eventId}` === key)?.seq;
      expect(seq).toBe(entry.version);
    }
    for (const s of subs) {
      const seqs = s.events().map((e) => e.seq);
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    }

    // BOB approves ALICE's call: the decision and the completion reach t1's finance and controller only.
    expect(await f.approve(BOB, aliceCall)).toEqual({ ok: true, status: 'executing' });
    await f.gate.runsIdle();
    await delivery.poll();
    await flush();
    const later = (s: ReturnType<typeof recorder>) => s.events().slice(s === financeT1 ? 2 : 1).map((e) => [e.type, e.holdId, e.status]);
    expect(later(financeT1)).toEqual([
      ['hold.decided', aliceCall, 'executing'],
      ['hold.completed', aliceCall, 'completed'],
    ]);
    expect(later(controllerT1)).toEqual(later(financeT1));
    expect(later(leadT1)).toEqual([]);
    expect(financeT2.holds()).toEqual([erinCall, erinPlan]);
    expect(leadT2.holds()).toEqual([erinPlan]);
    expect(delivery.status()).toMatchObject({ unscoped: 0, malformed: 0 });
    for (const s of delivery.status().subscribers) expect(s).toMatchObject({ queued: 0, missed: 0, failures: 0 });
  });

  it('EV-1: one subscriber stalled for ten minutes delays nothing for the other; after its backlog overflows, its next delivery reports missed, though no new event arrives in its scope', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: T0 });
    const h = synthetic();
    let stalled = true;
    const a = recorder('approvals finance', { tenant: T1, roles: ['finance'] });
    const b = recorder('approvals lead', { tenant: T1, roles: ['lead'] }, { stall: () => stalled });
    const delivery = deliver(h.store, [a.sub, b.sub], { contentKey: h.content, now: h.now, backlog: 5 });
    await delivery.start();

    // Ten minutes: an event in each scope every 30 seconds. A gets each one within a poll interval.
    for (let i = 0; i < 20; i += 1) {
      await h.emit({ holdId: `hold_a${i}`, approverRole: 'finance' });
      await h.emit({ holdId: `hold_b${i}`, approverRole: 'lead' });
      await vi.advanceTimersByTimeAsync(HOLD_EVENT_DEFAULTS.pollIntervalMs);
      expect(a.holds().at(-1)).toBe(`hold_a${i}`);
      await vi.advanceTimersByTimeAsync(30_000 - HOLD_EVENT_DEFAULTS.pollIntervalMs);
    }
    expect(a.holds()).toEqual(Array.from({ length: 20 }, (_, i) => `hold_a${i}`));
    expect(a.deliveries.every((d) => d.missed === 0)).toBe(true);
    expect(b.deliveries).toEqual([]);
    expect(b.attempts.length).toBeGreaterThan(5);
    // Each stalled attempt was abandoned at the delivery timeout: its signal aborted.
    expect(b.attempts.slice(0, -1).every((x) => x.signal.aborted)).toBe(true);
    const [statusA, statusB] = delivery.status().subscribers;
    expect(statusA).toMatchObject({ queued: 0, missed: 0, failures: 0, delivered: 20 });
    // B keeps its newest five; the fifteen older ones are counted, not kept.
    expect(statusB!.ackedThroughSeq).toBe(0);
    expect(statusB!.queued + statusB!.missed).toBeLessThanOrEqual(20);

    // B recovers. Nothing new arrives in its scope; A's scope keeps going.
    stalled = false;
    await h.emit({ holdId: 'hold_a20', approverRole: 'finance' });
    await vi.advanceTimersByTimeAsync(HOLD_EVENT_DEFAULTS.deliveryTimeoutMs + HOLD_EVENT_DEFAULTS.retryMaxMs);
    expect(a.holds().at(-1)).toBe('hold_a20');
    expect(b.deliveries).toHaveLength(1);
    expect(b.deliveries[0]!.missed).toBe(15);
    expect(b.deliveries[0]!.events.map((e) => e.holdId)).toEqual(['hold_b15', 'hold_b16', 'hold_b17', 'hold_b18', 'hold_b19']);
    expect(delivery.status().subscribers[1]).toMatchObject({ queued: 0, missed: 0, delivered: 5 });
    // Nothing in either delivery belongs to the other scope.
    expect(a.holds().every((id) => id.startsWith('hold_a'))).toBe(true);
  });

  it('EV-1: a failed delivery puts its events and its missed count back; the next retry reports both, with no new event in scope', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: T0 });
    const h = synthetic();
    let failing = false;
    const b = recorder('lead', { tenant: T1, roles: ['lead'] }, { stall: () => failing });
    const delivery = deliver(h.store, [b.sub], { contentKey: h.content, now: h.now, backlog: 2, deliveryTimeoutMs: 1_000 });
    await delivery.start();
    failing = true;
    for (let i = 0; i < 4; i += 1) await h.emit({ holdId: `hold_${i}`, approverRole: 'lead' });
    await vi.advanceTimersByTimeAsync(HOLD_EVENT_DEFAULTS.pollIntervalMs);
    // Failed attempts carry the missed count and put it back.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(b.attempts.filter((x) => x.signal.aborted).length).toBeGreaterThan(1);
    failing = false;
    await vi.advanceTimersByTimeAsync(HOLD_EVENT_DEFAULTS.retryMaxMs);
    expect(b.deliveries.map((d) => [d.missed, d.events.map((e) => e.holdId)])).toEqual([[2, ['hold_2', 'hold_3']]]);
  });
});

// ─── Scope details ──────────────────────────────────────────────────────────────

describe('hold-event scope', () => {
  it('an event whose hold has no tenant, whose record is gone, or which is past its tombstone reaches no subscriber and changes no missed count', async () => {
    const h = synthetic();
    const s = recorder('finance', { tenant: T1, roles: ['finance'] });
    const delivery = deliver(h.store, [s.sub], { contentKey: h.content, now: h.now, backlog: 2 });
    await h.emit({ holdId: 'hold_tenantless', tenant: null });
    await h.emit({ holdId: 'hold_gone', noRecord: true });
    await h.emit({ holdId: 'hold_old', record: { tombstoneUntil: T0 } });
    await h.emit({ holdId: 'hold_live', record: { tombstoneUntil: T0 + 1 } });
    await h.emit({ holdId: 'hold_other', tenant: T2 });
    // A call-hold record without alsoApprovedBy: its approver role alone.
    await h.emit({ holdId: 'hold_alone', record: { alsoApprovedBy: undefined } });
    await delivery.start();
    await flush();
    expect(s.holds()).toEqual(['hold_live', 'hold_alone']);
    expect(s.deliveries.map((d) => d.missed)).toEqual([0]);
    expect(delivery.status()).toMatchObject({ unscoped: 3, readThroughSeq: 6 });
  });

  it('21A-16b: a v: 1 hold\'s alternates hear its events only under the rule\'s own role (alternatesOf, as for who may decide it); a v: 2 hold stores them filtered and they always do', async () => {
    const run = async (ruleRole: string | undefined, v: 1 | 2): Promise<string[]> => {
      const h = synthetic();
      const controller = recorder('controller', { tenant: T1, roles: ['controller'] });
      const delivery = deliver(h.store, [controller.sub], {
        contentKey: h.content,
        now: h.now,
        ...(ruleRole === undefined ? {} : { ruleOf: (tool: string) => (tool === 'issue_refund' ? { hold: { approverRole: ruleRole } } : undefined) }),
      });
      await h.emit({ holdId: 'hold_1', alsoApprovedBy: ['controller'], record: { v } });
      await delivery.start();
      await flush();
      return controller.holds();
    };
    // The hold's role is the rule's own: the alternate hears it.
    expect(await run('finance', 1)).toEqual(['hold_1']);
    // An engine chose the role (the rule's differs), or there is no rule to ask: it doesn't.
    expect(await run('treasury', 1)).toEqual([]);
    expect(await run(undefined, 1)).toEqual([]);
    // A v: 2 hold keeps only the alternates that count.
    expect(await run('treasury', 2)).toEqual(['hold_1']);
    expect(await run(undefined, 2)).toEqual(['hold_1']);
  });

  it('a dead letter also reaches the tool\'s dead-letter and override roles: from hold.uncertain on, by the hold record as the duty reads it', async () => {
    const h = synthetic();
    const ops = recorder('operators', { tenant: T1, roles: ['ops'] });
    const overrides = recorder('overrides', { tenant: T1, roles: ['ops-lead'] });
    const finance = recorder('finance', { tenant: T1, roles: ['finance'] });
    const delivery = deliver(h.store, [ops.sub, overrides.sub, finance.sub], {
      contentKey: h.content,
      now: h.now,
      // The dead-letter role and the override role (18-12 review round 1).
      deadLetterRoles: (tool) => (tool === 'issue_refund' ? ['ops', 'ops-lead'] : []),
    });
    await delivery.start();
    const deadLetter = { deadLetterUntil: T0 + 86_400_000 };
    const steps: EmitInput[] = [
      { holdId: 'hold_1' },
      { holdId: 'hold_1', type: 'hold.decided', status: 'executing' },
      { holdId: 'hold_1', type: 'hold.uncertain', status: 'uncertain', record: deadLetter },
      { holdId: 'hold_1', type: 'hold.completed', status: 'completed', record: deadLetter },
      // A tool without a dead-letter role.
      { holdId: 'hold_2', tool: 'export_customers', type: 'hold.uncertain', status: 'uncertain' },
    ];
    // Read as they happen, the role hears the hold from the moment it is a dead letter.
    for (const step of steps) {
      await h.emit(step);
      await delivery.poll();
      await flush();
    }
    expect(ops.events().map((e) => [e.holdId, e.type])).toEqual([
      ['hold_1', 'hold.uncertain'],
      ['hold_1', 'hold.completed'],
    ]);
    expect(overrides.events()).toEqual(ops.events());
    expect(finance.events().map((e) => e.type)).toEqual(['hold.created', 'hold.decided', 'hold.uncertain', 'hold.completed', 'hold.uncertain']);
    // Events read only once the hold is already a dead letter go to the role too: it owns the hold by then.
    await h.emit({ holdId: 'hold_3' });
    await h.emit({ holdId: 'hold_3', type: 'hold.uncertain', status: 'uncertain', record: deadLetter });
    await delivery.poll();
    await flush();
    expect(ops.events().slice(2).map((e) => [e.holdId, e.type])).toEqual([
      ['hold_3', 'hold.created'],
      ['hold_3', 'hold.uncertain'],
    ]);
    expect(overrides.events()).toEqual(ops.events());

    // Without a dead-letter role hook, a dead letter goes to its approver roles only.
    const h2 = synthetic();
    const ops2 = recorder('operators', { tenant: T1, roles: ['ops'] });
    const d2 = deliver(h2.store, [ops2.sub], { contentKey: h2.content, now: h2.now });
    await h2.emit({ holdId: 'hold_1', type: 'hold.uncertain', status: 'uncertain' });
    await d2.start();
    await flush();
    expect(ops2.deliveries).toEqual([]);
  });

  it('a plan hold\'s record without approverRoles falls back to its approver role; events of one batch share a seq, are ordered by event ID and never split across deliveries', async () => {
    const h = synthetic();
    const s = recorder('lead', { tenant: T1, roles: ['lead', 'finance'] });
    const delivery = deliver(h.store, [s.sub], { contentKey: h.content, now: h.now, maxBatch: 2 });
    await h.emit({ holdId: 'hold_p', kind: 'plan', approverRole: 'lead' });
    const batch = await h.batch([{ holdId: 'hold_x' }, { holdId: 'hold_y' }, { holdId: 'hold_z' }]);
    await h.emit({ holdId: 'hold_w' });
    await h.emit({ holdId: 'hold_v' });
    await delivery.start();
    await flush();
    expect(s.deliveries.map((d) => d.events.map((e) => e.holdId))).toEqual([['hold_p'], ['hold_x', 'hold_y', 'hold_z'], ['hold_w', 'hold_v']]);
    expect(new Set(batch.map((e) => e.seq))).toEqual(new Set([0]));
    expect(new Set(s.deliveries[1]!.events.map((e) => e.seq)).size).toBe(1);
  });
});

// ─── Acknowledgements, retries and the stored position ──────────────────────────

describe('hold-event delivery: acknowledgements, retries and positions', () => {
  it('a partial acknowledgement keeps the rest for the next retry; one past the delivery counts only what it carried; a bad one or a throw is a failure', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: T0 });
    const h = synthetic();
    let mode: 'partial' | 'past' | 'bad' | 'throw' | 'ok' = 'partial';
    const s = recorder('finance', { tenant: T1, roles: ['finance'] }, {
      ack: (d) => {
        if (mode === 'partial') return d.events[0]!.seq;
        if (mode === 'past') return 1_000_000;
        if (mode === 'bad') return 'all';
        return undefined;
      },
    });
    const throwing: HoldEventSubscriber = {
      ...s.sub,
      deliver(d, signal) {
        if (mode === 'throw') throw new Error('subscriber bug');
        return s.sub.deliver(d, signal);
      },
    };
    const delivery = deliver(h.store, [throwing], { contentKey: h.content, now: h.now });
    const [e1, e2] = [await h.emit({ holdId: 'hold_1' }), await h.emit({ holdId: 'hold_2' })];
    await delivery.start();
    await flush();
    expect(s.holds()).toEqual(['hold_1', 'hold_2']);
    expect(delivery.status().subscribers[0]).toMatchObject({ ackedThroughSeq: 1, queued: 1, failures: 1, delivered: 1 });
    mode = 'past';
    await vi.advanceTimersByTimeAsync(HOLD_EVENT_DEFAULTS.retryInitialMs);
    expect(s.holds()).toEqual(['hold_1', 'hold_2', 'hold_2']);
    expect(delivery.status().subscribers[0]).toMatchObject({ ackedThroughSeq: 2, queued: 0, delivered: 2 });
    expect([e1.eventId, e2.eventId]).toEqual(s.events().slice(0, 2).map((e) => e.eventId));

    mode = 'bad';
    await h.emit({ holdId: 'hold_3' });
    await vi.advanceTimersByTimeAsync(HOLD_EVENT_DEFAULTS.pollIntervalMs);
    expect(delivery.status().subscribers[0]).toMatchObject({ ackedThroughSeq: 2, queued: 1, failures: 2 });
    mode = 'throw';
    await vi.advanceTimersByTimeAsync(HOLD_EVENT_DEFAULTS.retryInitialMs * 2);
    expect(delivery.status().subscribers[0]).toMatchObject({ ackedThroughSeq: 2, queued: 1, failures: 3 });
    mode = 'ok';
    await vi.advanceTimersByTimeAsync(HOLD_EVENT_DEFAULTS.retryInitialMs * 4);
    // hold_3's seq is past the two position writes in between.
    const third = s.events().at(-1)!;
    expect(third).toMatchObject({ holdId: 'hold_3', seq: 5 });
    expect(delivery.status().subscribers[0]).toMatchObject({ ackedThroughSeq: third.seq, queued: 0, failures: 3, delivered: 3 });
  });

  it('retries back off from retryInitialMs, doubling up to retryMaxMs; a delivery that ignores its signal is abandoned at the timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: T0 });
    const h = synthetic();
    const attempts: number[] = [];
    let hang = true;
    const sub: HoldEventSubscriber = {
      name: 'flaky',
      scope: { tenant: T1, roles: ['finance'] },
      deliver(d) {
        attempts.push(Date.now() - T0);
        if (hang) {
          hang = false;
          return new Promise(() => undefined);
        }
        return Promise.reject(new Error('down'));
      },
    };
    const delivery = deliver(h.store, [sub], {
      contentKey: h.content,
      now: h.now,
      retryInitialMs: 1_000,
      retryMaxMs: 4_000,
      deliveryTimeoutMs: 500,
    });
    await h.emit({ holdId: 'hold_1' });
    await delivery.start();
    await vi.advanceTimersByTimeAsync(20_000);
    // 0: hangs, abandoned at 500; then +1 s, +2 s, +4 s, +4 s ...
    expect(attempts.slice(0, 6)).toEqual([0, 1_500, 3_500, 7_500, 11_500, 15_500]);
    expect(delivery.status().subscribers[0]!.failures).toBe(attempts.length);
  });

  it('the acknowledged position is stored; a new duty resumes after it, and a subscriber with none starts at the beginning', async () => {
    const h = synthetic();
    const first = recorder('approvals / finance', { tenant: T1, roles: ['finance'] });
    const d1 = deliver(h.store, [first.sub], { contentKey: h.content, now: h.now });
    await h.emit({ holdId: 'hold_1' });
    await h.emit({ holdId: 'hold_2' });
    await d1.start();
    await flush();
    await d1.stop();
    expect(first.holds()).toEqual(['hold_1', 'hold_2']);
    const cursorKey = `${CURSOR_PREFIX}${encodeURIComponent('approvals / finance')}`;
    expect((await h.memory.get(cursorKey))!.value).toEqual({ v: 1, seq: 2 });
    // The stored position is a number under the subscriber's name: nothing of the holds.
    expect(JSON.stringify((await scanAll(h.memory, CURSOR_PREFIX)).map(([k, e]) => [k, e.value]))).not.toContain(T1);

    await h.emit({ holdId: 'hold_3' });
    const again = recorder('approvals / finance', { tenant: T1, roles: ['finance'] });
    const fresh = recorder('newcomer', { tenant: T1, roles: ['finance'] });
    const d2 = deliver(h.store, [again.sub, fresh.sub], { contentKey: h.content, now: h.now });
    await d2.start();
    await flush();
    expect(again.holds()).toEqual(['hold_3']);
    expect(fresh.holds()).toEqual(['hold_1', 'hold_2', 'hold_3']);
    // seq is the store version: the first duty's position write took one in between.
    const third = again.events()[0]!.seq;
    expect(third).toBe(4);
    expect((await h.memory.get(cursorKey))!.value).toEqual({ v: 1, seq: third });

    // Another copy stored a later position meanwhile: it is never moved back.
    await h.memory.commit({ expect: { [cursorKey]: (await h.memory.get(cursorKey))!.version }, put: { [cursorKey]: { v: 1, seq: 99 } } });
    await h.emit({ holdId: 'hold_4' });
    await d2.poll();
    await flush();
    await d2.stop();
    expect(again.holds()).toEqual(['hold_3', 'hold_4']);
    expect((await h.memory.get(cursorKey))!.value).toEqual({ v: 1, seq: 99 });
  });

  it('a position that can\'t be stored or read is counted and delivery goes on; a failed outbox read hands out nothing and is read again whole', async () => {
    let refuseCursor = true;
    let failGet = 0;
    let failHold = true;
    let failScan = false;
    const h = synthetic((memory) => ({
      ...fromMemory(memory),
      async get<T>(k: string, o?: { readonly fresh?: boolean }) {
        if (k.startsWith(CURSOR_PREFIX) && failGet > 0) {
          failGet -= 1;
          throw new Error('disk');
        }
        if (k.startsWith('hold/') && failHold) {
          failHold = false;
          throw new Error('disk');
        }
        return memory.get<T>(k, o);
      },
      commit(b, o) {
        if (refuseCursor && Object.keys(b.put).some((k) => k.startsWith(CURSOR_PREFIX))) return Promise.resolve({ ok: false as const, conflict: 'version:x' });
        return memory.commit(b, o);
      },
    }));
    const s = recorder('finance', { tenant: T1, roles: ['finance'] });
    failGet = 1;
    const delivery = deliver(h.store, [s.sub], { contentKey: h.content, now: h.now });
    await h.emit({ holdId: 'hold_1' });
    await h.emit({ holdId: 'hold_2' });
    await delivery.start();
    await flush();
    // The cursor read failed (start at the beginning); the first hold lookup failed: nothing handed out.
    expect(s.deliveries).toEqual([]);
    expect(delivery.status()).toMatchObject({ readFailures: 2, readThroughSeq: 0 });
    await delivery.poll();
    await flush();
    expect(s.holds()).toEqual(['hold_1', 'hold_2']);
    expect(delivery.status()).toMatchObject({ readThroughSeq: 2, cursorFailures: 1 });
    expect(await h.memory.get(`${CURSOR_PREFIX}finance`)).toBeUndefined();
    refuseCursor = false;
    await h.emit({ holdId: 'hold_3' });
    await delivery.poll();
    await flush();
    expect((await h.memory.get(`${CURSOR_PREFIX}finance`))!.value).toEqual({ v: 1, seq: 3 });

    // A scan that throws: counted, retried at the next poll.
    const broken = synthetic((memory) => ({
      ...fromMemory(memory),
      scan(p: string, o?: { readonly limit?: number }) {
        if (failScan) {
          failScan = false;
          throw new Error('disk');
        }
        return memory.scan(p, o);
      },
    }));
    failScan = true;
    const s2 = recorder('finance', { tenant: T1, roles: ['finance'] });
    const d2 = deliver(broken.store, [s2.sub], { contentKey: broken.content, now: broken.now });
    await broken.emit({ holdId: 'hold_1' });
    await d2.start();
    expect(d2.status().readFailures).toBe(1);
    await d2.poll();
    await flush();
    expect(s2.holds()).toEqual(['hold_1']);
  });

  it('an outbox entry that is not a hold event is counted once and skipped, also when its read is retried', async () => {
    let failHold = true;
    const h = synthetic((memory) => ({
      ...fromMemory(memory),
      async get<T>(k: string, o?: { readonly fresh?: boolean }) {
        if (k.startsWith('hold/') && failHold) {
          failHold = false;
          throw new Error('disk');
        }
        return memory.get<T>(k, o);
      },
    }));
    const s = recorder('finance', { tenant: T1, roles: ['finance'] });
    const delivery = deliver(h.store, [s.sub], { contentKey: h.content, now: h.now });
    await h.memory.commit({ put: { [`${OUTBOX_PREFIX}evt_bad`]: { v: 0, eventId: 'evt_bad', type: 'hold.created' } } });
    await h.emit({ holdId: 'hold_1' });
    await delivery.start();
    expect(delivery.status()).toMatchObject({ malformed: 0, readFailures: 1, readThroughSeq: 0 });
    await delivery.poll();
    await flush();
    expect(s.holds()).toEqual(['hold_1']);
    expect(delivery.status()).toMatchObject({ malformed: 1, readThroughSeq: 2 });
  });

  it('stop() aborts a delivery in flight, sends nothing more and ends reads; start() twice or after stop() does nothing', async () => {
    let release: () => void = () => undefined;
    let holdReads = false;
    const h = synthetic((memory) => ({
      ...fromMemory(memory),
      async get<T>(k: string, o?: { readonly fresh?: boolean }) {
        if (holdReads && k.startsWith('hold/')) await new Promise<void>((resolve) => (release = resolve));
        return memory.get<T>(k, o);
      },
    }));
    let signal: AbortSignal | undefined;
    let answer: (v: { ackedThroughSeq: number }) => void = () => undefined;
    const sub: HoldEventSubscriber = {
      name: 'slow',
      scope: { tenant: T1, roles: ['finance'] },
      deliver(_d, s) {
        signal = s;
        return new Promise((resolve) => (answer = resolve));
      },
    };
    const delivery = deliver(h.store, [sub], { contentKey: h.content, now: h.now });
    await h.emit({ holdId: 'hold_1' });
    await delivery.start();
    await delivery.start();
    await flush();
    expect(delivery.status().subscribers[0]!.delivering).toBe(true);
    // A read in progress when the duty stops hands nothing out.
    holdReads = true;
    await h.emit({ holdId: 'hold_2' });
    const reading = delivery.poll();
    await flush();
    await delivery.stop();
    release();
    await reading;
    expect(signal!.aborted).toBe(true);
    answer({ ackedThroughSeq: 1 });
    await flush();
    expect(delivery.status().subscribers[0]).toMatchObject({ queued: 0, ackedThroughSeq: 0, delivering: false });
    expect(delivery.status().readThroughSeq).toBe(1);
    await delivery.start();
    await delivery.poll();
    expect(delivery.status().readThroughSeq).toBe(1);
  });

  it('a poll the timer started before stop() schedules no other', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let scans = 0;
    let block = false;
    let release: () => void = () => undefined;
    const h = synthetic((memory) => ({
      ...fromMemory(memory),
      scan(p: string, o?: { readonly limit?: number }) {
        scans += 1;
        return memory.scan(p, o);
      },
      async get<T>(k: string, o?: { readonly fresh?: boolean }) {
        if (block && k.startsWith('hold/')) await new Promise<void>((resolve) => (release = resolve));
        return memory.get<T>(k, o);
      },
    }));
    const s = recorder('finance', { tenant: T1, roles: ['finance'] });
    const delivery = deliver(h.store, [s.sub], { contentKey: h.content, now: h.now });
    await delivery.start();
    block = true;
    await h.emit({ holdId: 'hold_1' });
    await vi.advanceTimersByTimeAsync(HOLD_EVENT_DEFAULTS.pollIntervalMs);
    expect(scans).toBe(2);
    await delivery.stop();
    release();
    await vi.advanceTimersByTimeAsync(HOLD_EVENT_DEFAULTS.pollIntervalMs * 10);
    expect(scans).toBe(2);
    expect(s.deliveries).toEqual([]);
  });

  it('refuses bad subscribers and options at creation', () => {
    const h = synthetic();
    const ok = recorder('a', { tenant: T1, roles: ['finance'] }).sub;
    const opts = { contentKey: h.content, now: h.now };
    const make = (subs: unknown, o: unknown = opts) => () => createHoldEventDelivery(h.store, subs as HoldEventSubscriber[], o as HoldEventDeliveryOptions);
    expect(make([])).toThrow('needs a non-empty array of subscribers');
    expect(make('x')).toThrow('needs a non-empty array of subscribers');
    expect(make([null])).toThrow('subscriber 0 must be an object');
    expect(make([{ ...ok, name: '' }])).toThrow('subscriber 0.name');
    expect(make([ok, { ...ok }])).toThrow('two hold-event subscribers are named "a"');
    expect(make([{ ...ok, scope: undefined }])).toThrow('subscriber 0.scope must be an object');
    expect(make([{ ...ok, scope: { tenant: '', roles: ['x'] } }])).toThrow('scope.tenant');
    // The longest canonical tenant (a 32-byte namespace, '/', a 256-byte label) is accepted; one byte more is not.
    const longest = `${'n'.repeat(32)}/${'é'.repeat(128)}`;
    expect(make([{ ...ok, scope: { tenant: longest, roles: ['x'] } }])).not.toThrow();
    expect(make([{ ...ok, scope: { tenant: `${longest}x`, roles: ['x'] } }])).toThrow('at most 289 bytes');
    expect(make([{ ...ok, scope: { tenant: T1, roles: [] } }])).toThrow('scope.roles');
    expect(make([{ ...ok, scope: { tenant: T1, roles: [''] } }])).toThrow('scope.roles');
    expect(make([{ ...ok, deliver: 'x' }])).toThrow('deliver must be a function');
    expect(make([ok], null)).toThrow('needs the content key ring and the gate clock');
    expect(make([ok], { contentKey: h.content })).toThrow('needs the content key ring and the gate clock');
    for (const name of ['pollIntervalMs', 'retryInitialMs', 'retryMaxMs', 'deliveryTimeoutMs', 'backlog', 'maxBatch']) {
      expect(make([ok], { ...opts, [name]: 0 })).toThrow(`${name} must be a positive integer, but it is 0`);
      expect(make([ok], { ...opts, [name]: 1.5 })).toThrow(`${name} must be a positive integer`);
    }
  });
});

// ─── EV-2: signed webhooks ──────────────────────────────────────────────────────

interface Received {
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
}

/** A local receiver on 127.0.0.1 with an ephemeral port. */
async function receiver(answer: (r: Received) => number | 'hang') {
  const requests: Received[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const r = { headers: req.headers, body: Buffer.concat(chunks) };
      requests.push(r);
      const status = answer(r);
      if (status === 'hang') return;
      res.statusCode = status;
      if (status >= 300 && status < 400) res.setHeader('location', '/elsewhere');
      res.end('answer body');
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/hold-events`, port, requests };
}

/** Send a captured delivery again, as an attacker would. */
async function replay(url: string, headers: Record<string, string>, body: Buffer): Promise<number> {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
  await res.arrayBuffer();
  return res.status;
}

const signatureHeaders = (h: IncomingHttpHeaders): Record<string, string> => ({
  [HOLD_WEBHOOK_HEADERS.timestamp]: h[HOLD_WEBHOOK_HEADERS.timestamp] as string,
  [HOLD_WEBHOOK_HEADERS.keyId]: h[HOLD_WEBHOOK_HEADERS.keyId] as string,
  [HOLD_WEBHOOK_HEADERS.signature]: h[HOLD_WEBHOOK_HEADERS.signature] as string,
});

describe('signed hold-event webhooks (EV-2)', () => {
  it('EV-2: a captured webhook delivery replayed after the tolerance is rejected by the reference receiver, and one with a changed timestamp fails the signature', async () => {
    const h = synthetic();
    const webhookKeys = testRing();
    let receiverNow = T0 + 2_000;
    const seen = new Map<string, number>();
    const verdicts: VerifyHoldWebhookResult[] = [];
    const rx = await receiver(({ headers, body }) => {
      const verdict = verifyHoldWebhook({ headers, body, keyRing: webhookKeys, seen, now: () => receiverNow });
      verdicts.push(verdict);
      return verdict.ok ? 204 : 401;
    });
    const sub = webhookSubscriber({ url: rx.url, scope: { tenant: T1, roles: ['lead'] }, keyRing: webhookKeys, now: h.now });
    const delivery = deliver(h.store, [sub], { contentKey: h.content, now: h.now });
    const event = await h.emit({ holdId: 'hold_plan', kind: 'plan', approverRole: 'finance', approverRoles: ['finance', 'lead'] });
    await delivery.start();
    await vi.waitFor(() => expect(delivery.status().subscribers[0]!.ackedThroughSeq).toBe(1));

    // The delivery: signed over "<ts>.<body>" with the webhook key's ID, the timestamp in seconds.
    const captured = rx.requests[0]!;
    expect(captured.headers['content-type']).toBe('application/json');
    expect(captured.headers[HOLD_WEBHOOK_HEADERS.timestamp]).toBe(String(Math.floor(T0 / 1000)));
    expect(captured.headers[HOLD_WEBHOOK_HEADERS.keyId]).toBe(webhookKeys.active.id);
    expect(captured.headers[HOLD_WEBHOOK_HEADERS.signature]).toBe(holdWebhookSignature(webhookKeys.active.key, Math.floor(T0 / 1000), captured.body));
    const body = JSON.parse(captured.body.toString('utf8')) as { events: HoldEvent[]; missed: number };
    expect(body).toEqual({ events: [{ ...event, seq: 1 }], missed: 0 });
    expect(Object.keys(body.events[0]!).sort()).toEqual([...EVENT_KEYS, 'approverRoles'].sort());
    expect(verdicts[0]).toEqual({
      ok: true,
      keyId: webhookKeys.active.id,
      timestamp: Math.floor(T0 / 1000),
      events: [{ ...event, seq: 1 }],
      duplicates: 0,
      missed: 0,
    });
    const headers = signatureHeaders(captured.headers);

    // Replayed within the tolerance: the very same delivery is refused.
    expect(await replay(rx.url, headers, captured.body)).toBe(401);
    expect(verdicts.at(-1)).toEqual({ ok: false, reason: 'replayed' });
    // Replayed after the tolerance (5 minutes and a second later, by the receiver's clock): stale.
    receiverNow = T0 + DEFAULT_TOLERANCE_SECONDS * 1000 + 1_000;
    expect(await replay(rx.url, headers, captured.body)).toBe(401);
    expect(verdicts.at(-1)).toEqual({ ok: false, reason: 'stale' });
    // The timestamp moved to the receiver's present: the signature no longer matches.
    const moved = { ...headers, [HOLD_WEBHOOK_HEADERS.timestamp]: String(Math.floor(receiverNow / 1000)) };
    expect(await replay(rx.url, moved, captured.body)).toBe(401);
    expect(verdicts.at(-1)).toEqual({ ok: false, reason: 'bad_signature' });
    // So is a changed body under the original timestamp.
    const tampered = Buffer.from(captured.body.toString('utf8').replace('"pending"', '"approved"'), 'utf8');
    receiverNow = T0 + 2_000;
    expect(await replay(rx.url, headers, tampered)).toBe(401);
    expect(verdicts.at(-1)).toEqual({ ok: false, reason: 'bad_signature' });
    expect(rx.requests).toHaveLength(5);
  });

  it('EV-2: a retry of an accepted delivery (new timestamp, same events) is accepted with its events counted as duplicates; a replay exactly at the tolerance is still refused', async () => {
    const keys = testRing();
    const event = { ...buildHoldEvent({ eventId: 'evt_1', type: 'hold.created', holdId: 'hold_1', kind: 'call', status: 'pending', approverRole: 'finance', at: T0 }), seq: 7 };
    const signed = (ts: number, events: readonly unknown[] = [event], missed = 0) => {
      const body = Buffer.from(JSON.stringify({ events, missed }), 'utf8');
      return {
        headers: {
          [HOLD_WEBHOOK_HEADERS.timestamp]: String(ts),
          [HOLD_WEBHOOK_HEADERS.keyId]: keys.active.id,
          [HOLD_WEBHOOK_HEADERS.signature]: holdWebhookSignature(keys.active.key, ts, body),
        },
        body,
      };
    };
    const seen = new Map<string, number>();
    const ts = Math.floor(T0 / 1000);
    const first = signed(ts);
    expect(verifyHoldWebhook({ ...first, keyRing: keys, seen, now: () => T0 })).toMatchObject({ ok: true, duplicates: 0, events: [event] });
    const retry = signed(ts + 30);
    expect(verifyHoldWebhook({ ...retry, keyRing: keys, seen, now: () => T0 + 30_000 })).toMatchObject({ ok: true, duplicates: 1, events: [] });
    // Exactly at the tolerance the first delivery is still in time, and still remembered.
    const edge = T0 + DEFAULT_TOLERANCE_SECONDS * 1000;
    expect(verifyHoldWebhook({ ...first, keyRing: keys, seen, now: () => edge })).toEqual({ ok: false, reason: 'replayed' });
    expect(verifyHoldWebhook({ ...first, keyRing: keys, seen, now: () => edge + 1 })).toEqual({ ok: false, reason: 'stale' });
    // Entries past their time are forgotten; a missed-only delivery carries its count.
    const later = signed(ts + 1_000, [], 4);
    expect(verifyHoldWebhook({ ...later, keyRing: keys, seen, now: () => T0 + 1_000_000 })).toMatchObject({ ok: true, events: [], missed: 4 });
    expect([...seen.keys()]).toEqual([later.headers[HOLD_WEBHOOK_HEADERS.signature]]);
  });
});

// ─── The webhook subscriber ─────────────────────────────────────────────────────

describe('webhookSubscriber', () => {
  const scope = { tenant: T1, roles: ['finance'] };
  const delivery = { events: [], missed: 1 };

  it('a non-2xx answer or a redirect (never followed) fails the delivery and the duty retries it; a 2xx acknowledges every event', async () => {
    const h = synthetic();
    const answers = [500, 302, 200];
    const rx = await receiver(() => answers.shift() ?? 200);
    const sub = webhookSubscriber({ url: rx.url, scope, keyRing: testRing(), now: h.now });
    const d = deliver(h.store, [sub], { contentKey: h.content, now: h.now, retryInitialMs: 5 });
    await h.emit({ holdId: 'hold_1' });
    await h.emit({ holdId: 'hold_2' });
    await d.start();
    await vi.waitFor(() => expect(d.status().subscribers[0]!.ackedThroughSeq).toBe(2));
    expect(d.status().subscribers[0]).toMatchObject({ failures: 2, delivered: 2 });
    // Three posts to the configured URL; the redirect's location was never asked for.
    expect(rx.requests.map((r) => r.headers.host)).toEqual(Array(3).fill(`127.0.0.1:${rx.port}`));
    expect(rx.requests.map((r) => JSON.parse(r.body.toString('utf8')).events.length)).toEqual([2, 2, 2]);
    await expect(sub.deliver(delivery, new AbortController().signal)).resolves.toEqual({ ackedThroughSeq: 0 });
  });

  it('an aborted signal ends a delivery whose receiver never answers; https URLs use TLS', async () => {
    const rx = await receiver(() => 'hang');
    const sub = webhookSubscriber({ url: rx.url, scope, keyRing: testRing(), now: () => T0 });
    const controller = new AbortController();
    const pending = sub.deliver(delivery, controller.signal);
    await vi.waitFor(() => expect(rx.requests).toHaveLength(1));
    controller.abort();
    await expect(pending).rejects.toThrow();
    // A TLS handshake against the plain-HTTP receiver fails.
    const tls = webhookSubscriber({ url: `https://127.0.0.1:${rx.port}/x`, scope, keyRing: testRing(), now: () => T0 });
    await expect(tls.deliver(delivery, new AbortController().signal)).rejects.toThrow();
  });

  it('refuses URLs other than https: or http: to a loopback host, without repeating them; checks the key, the clock and the scope; names itself by origin only, never the path (20-02)', () => {
    const keyRing = testRing();
    const make = (o: Record<string, unknown>) => () => webhookSubscriber({ url: 'https://example.com/hook', scope, keyRing, now: () => T0, ...o } as Parameters<typeof webhookSubscriber>[0]);
    expect(make({ url: 'not a url, secret-token' })).toThrow(/^MCPack: the hold-event webhook URL is not a valid URL\.$/);
    expect(make({ url: 'http://example.com/hook' })).toThrow('must use https: (http: only to a loopback host), but it uses http://');
    expect(make({ url: 'ftp://127.0.0.1/hook' })).toThrow('but it uses ftp://');
    for (const url of ['http://localhost:9/x', 'http://127.0.0.2:9/x', 'http://[::1]:9/x', new URL('https://example.com/a')]) {
      expect(make({ url })).not.toThrow();
    }
    expect(make({ url: 'https://user:pw@example.com/hook?token=abc#f' })().name).toBe('webhook https://example.com');
    expect(make({ url: 'https://example.com:8443/hooks/s3cr3t-path' })().name).toBe('webhook https://example.com:8443');
    expect(make({ name: 'mine' })().name).toBe('mine');
    expect(make({ keyRing: undefined })).toThrow('keyRing.active must have an id');
    expect(make({ keyRing: { active: { id: 'bad id', key: keyRing.active.key }, retired: [] } })).toThrow('must have an id');
    const short = { active: { id: 'wh1', key: new Uint8Array(16).fill(7) }, retired: [] };
    expect(make({ keyRing: short })).toThrow('(key ID "wh1") must be 32 key bytes');
    expect(make({ now: undefined })).toThrow('needs the gate clock');
    expect(make({ scope: { tenant: T1, roles: 'finance' } })).toThrow('scope.roles must be a non-empty array');
    const sub = make({})();
    expect(sub.scope).toEqual(scope);
    expect(Object.isFrozen(sub)).toBe(true);
  });
});

// ─── The receiver-side check ────────────────────────────────────────────────────

describe('verifyHoldWebhook', () => {
  const keys = testRing();
  const ts = Math.floor(T0 / 1000);
  const goodEvent = { ...buildHoldEvent({ eventId: 'evt_1', type: 'hold.decided', holdId: 'hold_1', kind: 'call', status: 'denied', approverRole: 'finance', at: T0 }), seq: 3 };
  const sign = (body: string | Buffer, key: Uint8Array = keys.active.key, keyId = keys.active.id, at = ts) => ({
    [HOLD_WEBHOOK_HEADERS.timestamp]: String(at),
    [HOLD_WEBHOOK_HEADERS.keyId]: keyId,
    [HOLD_WEBHOOK_HEADERS.signature]: holdWebhookSignature(key, at, Buffer.from(body)),
  });
  const check = (headers: Record<string, unknown> | Headers, body: string | Uint8Array, extra: Record<string, unknown> = {}) =>
    verifyHoldWebhook({ headers: headers as Record<string, string>, body, keyRing: keys, seen: new Map(), now: () => T0, ...extra });
  const bodyOf = (value: unknown) => JSON.stringify(value);

  it('reads headers in any letter case or from a fetch Headers; a missing, repeated or ill-formed header is malformed', () => {
    const body = bodyOf({ events: [goodEvent], missed: 0 });
    const headers = sign(body);
    expect(check(headers, body)).toMatchObject({ ok: true, events: [goodEvent] });
    const upper = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toUpperCase(), v]));
    expect(check(upper, body)).toMatchObject({ ok: true });
    expect(check(new Headers(headers), body)).toMatchObject({ ok: true });
    expect(check(new Headers({ ...headers, [HOLD_WEBHOOK_HEADERS.keyId]: '' }), body)).toEqual({ ok: false, reason: 'malformed' });
    const { [HOLD_WEBHOOK_HEADERS.signature]: _unsigned, ...unsigned } = headers;
    expect(check(new Headers(unsigned), body)).toEqual({ ok: false, reason: 'malformed' });
    const fetchRepeated = new Headers(headers);
    fetchRepeated.append(HOLD_WEBHOOK_HEADERS.timestamp, String(ts));
    expect(check(fetchRepeated, body)).toEqual({ ok: false, reason: 'malformed' });
    for (const name of Object.values(HOLD_WEBHOOK_HEADERS)) {
      const { [name]: _gone, ...rest } = headers;
      expect(check(rest, body)).toEqual({ ok: false, reason: 'malformed' });
      expect(check({ ...headers, [name.toUpperCase()]: headers[name] }, body)).toEqual({ ok: false, reason: 'malformed' });
      expect(check({ ...headers, [name]: [headers[name], headers[name]] }, body)).toEqual({ ok: false, reason: 'malformed' });
    }
    expect(check({ ...headers, [HOLD_WEBHOOK_HEADERS.timestamp]: '-5' }, body)).toEqual({ ok: false, reason: 'malformed' });
    expect(check({ ...headers, [HOLD_WEBHOOK_HEADERS.keyId]: 'k 1' }, body)).toEqual({ ok: false, reason: 'malformed' });
    expect(check({ ...headers, [HOLD_WEBHOOK_HEADERS.signature]: 'v2=00' }, body)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('checks the key ID against the active and retired keys, then the signature in constant time, then the clock', () => {
    const body = bodyOf({ events: [goodEvent], missed: 0 });
    const old = testRing().active;
    const ring: KeyRing = { active: keys.active, retired: [{ id: 'old', key: old.key }] };
    expect(check(sign(body, old.key, 'old'), body, { keyRing: ring })).toMatchObject({ ok: true, keyId: 'old' });
    expect(check(sign(body, old.key, 'old'), body)).toEqual({ ok: false, reason: 'unknown_key' });
    expect(check(sign(body, old.key), body)).toEqual({ ok: false, reason: 'bad_signature' });
    // The body is checked as received, as bytes or as text.
    expect(check(sign(body), Buffer.from(body))).toMatchObject({ ok: true });
    expect(check(sign(body), ` ${body}`)).toEqual({ ok: false, reason: 'bad_signature' });
    expect(check(sign(body, keys.active.key, keys.active.id, ts - 301), body)).toEqual({ ok: false, reason: 'stale' });
    expect(check(sign(body, keys.active.key, keys.active.id, ts + 301), body)).toEqual({ ok: false, reason: 'stale' });
    expect(check(sign(body, keys.active.key, keys.active.id, ts - 301), body, { toleranceSeconds: 600 })).toMatchObject({ ok: true });
    // The receiver's own clock by default.
    const nowTs = Math.floor(Date.now() / 1000);
    expect(verifyHoldWebhook({ headers: sign(body, keys.active.key, keys.active.id, nowTs), body, keyRing: keys, seen: new Map() })).toMatchObject({ ok: true });
  });

  it('a signed body that is not a delivery of hold events is malformed', () => {
    const bad = [
      'not json',
      bodyOf([goodEvent]),
      bodyOf(null),
      bodyOf({ events: 'x', missed: 0 }),
      bodyOf({ events: [], missed: -1 }),
      bodyOf({ events: [], missed: 1.5 }),
      bodyOf({ events: [{ ...goodEvent, type: 'hold.approved' }], missed: 0 }),
      bodyOf({ events: [{ ...goodEvent, v: 1 }], missed: 0 }),
      bodyOf({ events: [{ ...goodEvent, kind: 'task' }], missed: 0 }),
      bodyOf({ events: [{ ...goodEvent, status: 'done' }], missed: 0 }),
      bodyOf({ events: [{ ...goodEvent, seq: -1 }], missed: 0 }),
      bodyOf({ events: [{ ...goodEvent, at: 'now' }], missed: 0 }),
      bodyOf({ events: [{ ...goodEvent, eventId: '' }], missed: 0 }),
      bodyOf({ events: [{ ...goodEvent, approverRoles: 'finance' }], missed: 0 }),
      bodyOf({ events: [{ ...goodEvent, approverRoles: [7] }], missed: 0 }),
      bodyOf({ events: [goodEvent, 'x'], missed: 0 }),
    ];
    for (const body of bad) expect(check(sign(body), body)).toEqual({ ok: false, reason: 'malformed' });
    // Fields beyond ADR-004's are dropped, a plan hold's roles kept.
    const extra = bodyOf({ events: [{ ...goodEvent, approverRoles: ['finance', 'lead'], tenant: T1 }], missed: 0 });
    const ok = check(sign(extra), extra);
    expect(ok).toMatchObject({ ok: true, events: [{ ...goodEvent, approverRoles: ['finance', 'lead'] }] });
    if (!ok.ok) throw new Error('expected an accepted delivery');
    expect(Object.keys(ok.events[0]!)).not.toContain('tenant');
    expect(parseHoldEvent(goodEvent, 9)).toEqual({ ...goodEvent, seq: 9 });
    expect(parseHoldEvent([goodEvent])).toBeUndefined();
  });

  it('refuses bad options: tolerance, seen and the key ring', () => {
    const body = bodyOf({ events: [], missed: 0 });
    for (const toleranceSeconds of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '300']) {
      expect(() => check(sign(body), body, { toleranceSeconds })).toThrow('toleranceSeconds must be a positive number');
    }
    expect(() => check(sign(body), body, { seen: {} })).toThrow('needs a seen Map');
    expect(() => check(sign(body), body, { keyRing: { active: keys.active, retired: [{ id: 'x', key: new Uint8Array(8) }] } })).toThrow(
      'keyRing.retired[0] (key ID "x") must be 32 key bytes',
    );
    expect(() => check(sign(body), body, { keyRing: undefined })).toThrow('keyRing.active must have an id');
  });

  it('the public entry exports verifyHoldWebhook', () => {
    expect(publicApi.verifyHoldWebhook).toBe(verifyHoldWebhook);
  });
});

// ─── The removal floor (draft §7.1; carry 7; 20-07b) ────────────────────────────

describe('verifyHoldWebhook: the removal floor (draft §7.1)', () => {
  const keys = testRing();
  const TS = Math.floor(T0 / 1000);
  const TOLERANCE_MS = DEFAULT_TOLERANCE_SECONDS * 1000;
  const SIGNATURE = HOLD_WEBHOOK_HEADERS.signature;
  /** A delivery of one event (`evt_<n>`), stamped `at` (seconds) by the sender's gate clock and signed with `key`. */
  const delivery = (at: number, n: number, key: Uint8Array = keys.active.key) => {
    const event = {
      ...buildHoldEvent({ eventId: `evt_${n}`, type: 'hold.created', holdId: `hold_${n}`, kind: 'call', status: 'pending', approverRole: 'finance', at: at * 1000 }),
      seq: n,
    };
    const body = Buffer.from(JSON.stringify({ events: [event], missed: 0 }), 'utf8');
    return {
      headers: {
        [HOLD_WEBHOOK_HEADERS.timestamp]: String(at),
        [HOLD_WEBHOOK_HEADERS.keyId]: keys.active.id,
        [SIGNATURE]: holdWebhookSignature(key, at, body),
      },
      body,
    };
  };
  type Delivery = ReturnType<typeof delivery>;
  /** A receiver: one `seen` map, and a clock (ms) the test sets; never the real one. */
  const receiver = () => {
    const rx = {
      seen: new Map<string, number>(),
      clock: T0,
      check: (d: Delivery) => verifyHoldWebhook({ ...d, keyRing: keys, seen: rx.seen, now: () => rx.clock }),
    };
    return rx;
  };
  /** A receiver that accepted `first` (stamped TS) and then, a second after its time, removed it with a later delivery. */
  const removedFirst = () => {
    const rx = receiver();
    const first = delivery(TS, 1);
    expect(rx.check(first)).toMatchObject({ ok: true, events: [expect.objectContaining({ eventId: 'evt_1' })] });
    rx.clock = T0 + TOLERANCE_MS + 1_000;
    expect(rx.check(delivery(TS + 301, 2))).toMatchObject({ ok: true });
    expect(rx.seen.has(first.headers[SIGNATURE])).toBe(false);
    return { rx, first };
  };

  it('a delivery whose memory was removed, replayed after the receiver clock steps back 2.6 s: stale, and its events are not taken again', () => {
    const { rx, first } = removedFirst();
    rx.clock -= 2_600;
    expect(rx.check(first)).toEqual({ ok: false, reason: 'stale' });
    expect(rx.seen.has('evt_1')).toBe(false);
    expect(rx.seen.has(first.headers[SIGNATURE])).toBe(false);
  });

  it('the same after a 15 s step back, for every delivery removed before the step', () => {
    const rx = receiver();
    const first = delivery(TS, 1);
    const second = delivery(TS + 5, 2);
    expect(rx.check(first)).toMatchObject({ ok: true });
    rx.clock = T0 + 5_000;
    expect(rx.check(second)).toMatchObject({ ok: true });
    rx.clock = T0 + TOLERANCE_MS + 10_000;
    const third = delivery(TS + 310, 3);
    expect(rx.check(third)).toMatchObject({ ok: true });
    rx.clock -= 15_000;
    expect(rx.check(first)).toEqual({ ok: false, reason: 'stale' });
    expect(rx.check(second)).toEqual({ ok: false, reason: 'stale' });
    // A delivery still remembered is a replay, as before.
    expect(rx.check(third)).toEqual({ ok: false, reason: 'replayed' });
  });

  it('with a steady clock, a delivery a minute for 40 minutes is all accepted, the oldest still in time included; a step back of 90 s then refuses only the removed ones', () => {
    const rx = receiver();
    const sent: Delivery[] = [];
    for (let i = 0; i < 40; i += 1) {
      rx.clock = T0 + i * 60_000 + 999;
      sent.push(delivery(TS + i * 60, 100 + i));
      expect(rx.check(sent[i]!)).toMatchObject({ ok: true, duplicates: 0 });
    }
    // A minute later, one stamped exactly the tolerance ago: its time is now, above everything removed.
    rx.clock = T0 + 40 * 60_000;
    expect(rx.check(delivery(TS + 40 * 60 - DEFAULT_TOLERANCE_SECONDS, 200))).toMatchObject({ ok: true, duplicates: 0 });
    // Back 90 s: delivery 34 (removed) is in time again and refused; delivery 35 (remembered) is a replay.
    rx.clock -= 90_000;
    expect(rx.seen.has(sent[34]!.headers[SIGNATURE])).toBe(false);
    expect(rx.check(sent[34]!)).toEqual({ ok: false, reason: 'stale' });
    expect(rx.check(sent[35]!)).toEqual({ ok: false, reason: 'replayed' });
  });

  it('after a forward jump of the receiver clock, newer good deliveries are accepted, before and after it corrects; the replay of a removed one is stale', () => {
    const rx = receiver();
    const first = delivery(TS, 1);
    expect(rx.check(first)).toMatchObject({ ok: true });
    // The receiver's clock runs 290 s ahead of the sender's: the next delivery removes first's memory.
    rx.clock = T0 + 60_000 + 290_000;
    expect(rx.check(delivery(TS + 60, 2))).toMatchObject({ ok: true });
    expect(rx.seen.has(first.headers[SIGNATURE])).toBe(false);
    rx.clock += 1_000;
    expect(rx.check(delivery(TS + 61, 3))).toMatchObject({ ok: true });
    // Corrected back to the sender's time: the sender's gate clock never goes back, so its new deliveries are above every removed one.
    rx.clock = T0 + 62_000;
    expect(rx.check(delivery(TS + 62, 4))).toMatchObject({ ok: true });
    expect(rx.check(first)).toEqual({ ok: false, reason: 'stale' });
  });

  it('a delivery refused before the removal step (bad signature, stale, malformed) doesn\'t move the floor, however far ahead its timestamp', () => {
    const rx = receiver();
    const first = delivery(TS, 1);
    expect(rx.check(first)).toMatchObject({ ok: true });
    rx.clock = T0 + TOLERANCE_MS + 1_000;
    const forger = testRing().active.key;
    expect(rx.check(delivery(TS + 301, 2, forger))).toEqual({ ok: false, reason: 'bad_signature' });
    expect(rx.check(delivery(TS + 100_000, 3, forger))).toEqual({ ok: false, reason: 'bad_signature' });
    expect(rx.check(delivery(TS + 100_000, 4))).toEqual({ ok: false, reason: 'stale' });
    const malformed = Buffer.from(JSON.stringify({ events: 'none', missed: 0 }), 'utf8');
    const headers = {
      [HOLD_WEBHOOK_HEADERS.timestamp]: String(TS + 301),
      [HOLD_WEBHOOK_HEADERS.keyId]: keys.active.id,
      [SIGNATURE]: holdWebhookSignature(keys.active.key, TS + 301, malformed),
    };
    expect(rx.check({ headers, body: malformed })).toEqual({ ok: false, reason: 'malformed' });
    // None reached the removal step: first is still remembered.
    expect(rx.seen.has(first.headers[SIGNATURE])).toBe(true);
    // A good delivery removes it; the floor is first's time, not a forged one: a good delivery just above it is accepted.
    expect(rx.check(delivery(TS + 301, 5))).toMatchObject({ ok: true });
    expect(rx.check(delivery(TS + 2, 6))).toMatchObject({ ok: true });
    rx.clock -= 2_600;
    expect(rx.check(first)).toEqual({ ok: false, reason: 'stale' });
  });

  it('a new map starts with no floor; each map keeps its own, and clearing a map keeps its floor', () => {
    const { rx: a, first } = removedFirst();
    a.clock -= 2_600;
    expect(a.check(first)).toEqual({ ok: false, reason: 'stale' });
    // A new map has no history, as before: first is accepted there once, then remembered.
    const b = receiver();
    b.clock = a.clock;
    expect(b.check(first)).toMatchObject({ ok: true, events: [expect.objectContaining({ eventId: 'evt_1' })] });
    expect(b.check(first)).toEqual({ ok: false, reason: 'replayed' });
    // a's floor is its own.
    expect(a.check(first)).toEqual({ ok: false, reason: 'stale' });
    a.seen.clear();
    expect(a.check(first)).toEqual({ ok: false, reason: 'stale' });
  });
});

async function scanAll(store: StateStore, prefix: string) {
  const out: [string, { readonly version: number; readonly value: unknown }][] = [];
  for await (const [key, entry] of store.scan(prefix)) out.push([key, entry]);
  return out;
}

describe('a quiet subscriber does not hold every event for ever', () => {
  const cursor = async (store: StateStore, name: string): Promise<number> =>
    ((await store.get(`${CURSOR_PREFIX}${name}`))?.value as { seq: number } | undefined)?.seq ?? 0;
  const ACTIVE = { tenant: T1, roles: ['finance'] } as const;
  const QUIET = { tenant: T1, roles: ['legal'] } as const;

  /** The store, counting commits that write the quiet subscriber's position. */
  function counting(count: { n: number }) {
    return (memory: MemoryStateStore): StateStore => ({
      ...fromMemory(memory),
      commit: (b, o) => {
        if (Object.hasOwn(b.put ?? {}, `${CURSOR_PREFIX}quiet`)) count.n += 1;
        return memory.commit(b, o);
      },
    });
  }

  it('its position passes events outside its scope, without a delivery, with one commit for many', async () => {
    const writes = { n: 0 };
    const h = synthetic(counting(writes));
    const active = recorder('active', ACTIVE);
    const quiet = recorder('quiet', QUIET);
    const delivery = deliver(h.store, [active.sub, quiet.sub], { contentKey: h.content, now: h.now });
    let last = 0;
    for (let i = 0; i < 30; i += 1) await h.emit({ holdId: `hold_${i}` });
    await delivery.start();
    await flush();
    await delivery.stop();
    last = active.events().at(-1)!.seq;
    expect(quiet.deliveries).toEqual([]);
    expect(await cursor(h.memory, 'quiet')).toBe(last);
    expect(writes.n).toBe(1);
    expect((await outboxRetention(h.memory, ['active', 'quiet'])).ackedThroughSeq).toBe(last);
  });

  it('never passes an event in its scope that it has not acknowledged, and passes what comes before and after once it has', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: T0 });
    const h = synthetic();
    let down = true;
    const quiet = recorder('quiet', QUIET, { ack: (d) => (down ? 'no' : Math.max(0, ...d.events.map((e) => e.seq))) });
    const active = recorder('active', ACTIVE);
    const delivery = deliver(h.store, [active.sub, quiet.sub], { contentKey: h.content, now: h.now });
    await h.emit({ holdId: 'before' });
    await delivery.start();
    await flush();
    const passed = await cursor(h.memory, 'quiet');
    expect(passed).toBeGreaterThan(0);
    await h.emit({ holdId: 'mine', approverRole: 'legal' });
    await h.emit({ holdId: 'after' });
    await vi.advanceTimersByTimeAsync(HOLD_EVENT_DEFAULTS.pollIntervalMs * 5);
    // The one beside a failing subscriber goes on; the failing one stays before its own event.
    expect(active.holds()).toEqual(['before', 'after']);
    expect(await cursor(h.memory, 'quiet')).toBe(passed);
    expect(await cursor(h.memory, 'active')).toBeGreaterThan(passed);
    down = false;
    await vi.advanceTimersByTimeAsync(HOLD_EVENT_DEFAULTS.retryMaxMs);
    expect(await cursor(h.memory, 'quiet')).toBe(await cursor(h.memory, 'active'));
    expect(quiet.holds().every((id) => id === 'mine')).toBe(true);
  });

  it('does not pass events dropped into `missed` until the count is acknowledged', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: T0 });
    const h = synthetic();
    let down = true;
    const s = recorder('quiet', QUIET, { ack: (d) => (down ? 'no' : Math.max(0, ...d.events.map((e) => e.seq))) });
    const delivery = deliver(h.store, [s.sub], { contentKey: h.content, now: h.now, backlog: 1 });
    await h.emit({ holdId: 'a', approverRole: 'legal' });
    await h.emit({ holdId: 'b', approverRole: 'legal' });
    await h.emit({ holdId: 'c' });
    await delivery.start();
    await vi.advanceTimersByTimeAsync(HOLD_EVENT_DEFAULTS.pollIntervalMs * 3);
    expect(await cursor(h.memory, 'quiet')).toBe(0);
    down = false;
    await vi.advanceTimersByTimeAsync(HOLD_EVENT_DEFAULTS.retryMaxMs);
    expect(s.deliveries.at(-1)).toMatchObject({ missed: 1 });
    expect(await cursor(h.memory, 'quiet')).toBeGreaterThan(0);
  });

  it('a restart with a wider scope goes on from the passed position: old events are not sent', async () => {
    const h = synthetic();
    const quiet = recorder('quiet', QUIET);
    const d1 = deliver(h.store, [quiet.sub], { contentKey: h.content, now: h.now });
    await h.emit({ holdId: 'old' });
    await d1.start();
    await flush();
    await d1.stop();
    const wider = recorder('quiet', { tenant: T1, roles: ['legal', 'finance'] });
    const d2 = deliver(h.store, [wider.sub], { contentKey: h.content, now: h.now });
    await h.emit({ holdId: 'new' });
    await d2.start();
    await flush();
    expect(wider.holds()).toEqual(['new']);
  });

  it('two copies: only the one with the duty moves the position', async () => {
    const h = synthetic();
    await h.memory.commit({ put: { 'duty/x': 1 } });
    const version = (await h.memory.get('duty/x'))!.version;
    const a = recorder('quiet', QUIET);
    const lost = deliver(h.store, [a.sub], { contentKey: h.content, now: h.now, fence: () => null });
    await h.emit({ holdId: 'hold_1' });
    await lost.poll();
    await flush();
    expect(await cursor(h.memory, 'quiet')).toBe(0);
    const stale = deliver(h.store, [a.sub], { contentKey: h.content, now: h.now, fence: () => ({ 'duty/x': version + 100 }) });
    await stale.poll();
    await flush();
    expect(await cursor(h.memory, 'quiet')).toBe(0);
    const holder = deliver(h.store, [a.sub], { contentKey: h.content, now: h.now, fence: () => ({ 'duty/x': version }) });
    await holder.poll();
    await flush();
    await holder.stop();
    expect(await cursor(h.memory, 'quiet')).toBeGreaterThan(0);
  });

  it('a position that could not be stored is stored at a later read', async () => {
    let fail = true;
    const h = synthetic((memory) => ({
      ...fromMemory(memory),
      commit: (b, o) => (fail ? Promise.reject(new Error('disk')) : memory.commit(b, o)),
    }));
    const delivery = deliver(h.store, [recorder('quiet', QUIET).sub], { contentKey: h.content, now: h.now });
    await h.emit({ holdId: 'hold_1' });
    await delivery.poll();
    await flush();
    expect(await cursor(h.memory, 'quiet')).toBe(0);
    fail = false;
    await delivery.poll();
    await flush();
    await delivery.stop();
    expect(await cursor(h.memory, 'quiet')).toBeGreaterThan(0);
  });
});
