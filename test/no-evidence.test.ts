/**
 * Board Q1 (b), D-19-04: a role-only deployment (no journal, no rulebook, no
 * risk engine) runs as v1.1 did, without evidence (19-FIX-noplan-latency).
 *
 * - ND-1: a role-only deployment builds and writes no evidence record at any
 *   decision it can reach; its store keeps state only (an operation MCPack
 *   names, an approved plan).
 * - ND-2: getAnalytics() answers the same with or without evidence: one
 *   scripted run on a gate that keeps evidence and on one that doesn't gives
 *   the same calls and denials, with 19-11's meaning, and the same answers.
 * - ND-3: a deployment with a rulebook, a risk engine, a journal or an
 *   injected store (the journal's stand-in in tests) keeps evidence.
 * - ND-4: the store of a deployment without evidence: evidence records are
 *   left out with their `expect: 0`, the rest of the batch commits as it was.
 * - ND-5: without evidence, the P1-5 fast path skips stage 9's hook; a gate
 *   with a rulebook or a risk engine refuses to run without evidence.
 * - ND-6: handle.metrics() of a role-only deployment (§8).
 * - ND-7: a role-only deployment's store doesn't grow with its calls; the
 *   clock alarm warns and writes nothing.
 * - ND-8 (21A-24a): a call dispatched with no settler has its result's
 *   `_meta` filtered too (contracts draft 3.7, MT-7).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { Server } from '@modelcontextprotocol/server';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import type { Principal } from '../src/contracts.js';
import { MCPackEngine } from '../src/core.js';
import type { RiskEngine } from '../src/engine/risk-engine.js';
import { createGate } from '../src/gate.js';
import type { Gate } from '../src/gate.js';
import { createMCPackServer, mcpack } from '../src/index.js';
import { createQuotas } from '../src/pipeline/reserve.js';
import { createPipeline, NO_RULEBOOK_POLICY_HASH } from '../src/pipeline/stages.js';
import type { StagedCall } from '../src/pipeline/stages.js';
import { snapshotRoleConfig } from '../src/roles.js';
import type { NormalisedRulebook } from '../src/rulebook/types.js';
import { startAssembled } from '../src/serve.js';
import { assembleEnforcing } from './support/enforce.js';
import { createGateClock, createMemoryStateStore } from '../src/state/memory-store.js';
import type { MemoryStateStore } from '../src/state/memory-store.js';
import * as records from '../src/state/records.js';
import { EVIDENCE_PREFIX, takesEvidence, withoutEvidence } from '../src/state/records.js';
import type { CallerEvidenceRecord, CommitBatch, StateStore } from '../src/state/store.js';
import { createTestMemoryStateStore } from '../src/state/test-only.js';
import type { AnalyticsSnapshot, RoleConfig } from '../src/types.js';
import { testRing } from './support/counting-upstream.js';
import { testPrincipal } from './support/gate-harness.js';
import { createStdioPair } from './support/line-transport.js';

// Every memory store a deployment builds, so a test can read the store of a deployment it can't reach otherwise.
const created = vi.hoisted(() => ({ stores: [] as MemoryStateStore[] }));
vi.mock('../src/state/memory-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/state/memory-store.js')>();
  return {
    ...actual,
    createMemoryStateStore: (...args: Parameters<typeof actual.createMemoryStateStore>) => {
      const store = actual.createMemoryStateStore(...args);
      created.stores.push(store);
      return store;
    },
  };
});
// The record builders, counted: "build none" (D-19-04) is checked, not only "write none".
vi.mock('../src/state/records.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/state/records.js')>();
  return {
    ...actual,
    buildCallerEvidence: vi.fn(actual.buildCallerEvidence),
    buildGateEvidence: vi.fn(actual.buildGateEvidence),
    buildClockEvidence: vi.fn(actual.buildClockEvidence),
  };
});
const built = (): number =>
  vi.mocked(records.buildCallerEvidence).mock.calls.length +
  vi.mocked(records.buildGateEvidence).mock.calls.length +
  vi.mocked(records.buildClockEvidence).mock.calls.length;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  vi.restoreAllMocks();
});

const signal = (): AbortSignal => new AbortController().signal;
const textOf = (result: CallToolResult): string => (result.content[0] as { text: string }).text;

/** Every key under `prefix` in a store. */
async function keysOf(store: StateStore, prefix = ''): Promise<string[]> {
  const out: string[] = [];
  for await (const [key] of store.scan(prefix)) out.push(key);
  return out;
}

// ─── A gate twin: one keeps evidence, one doesn't ────────────────────────────

const ALICE = testPrincipal({ subject: 'alice' }); // reader
const BOB = testPrincipal({ subject: 'bob' }); // writer: inherits reader
const CAROL = testPrincipal({ subject: 'carol' }); // admin: '*'
const MALLORY = testPrincipal({ subject: 'mallory' }); // no role
const ROLE_BY_SUBJECT = new Map([
  ['alice', 'reader'],
  ['bob', 'writer'],
  ['carol', 'admin'],
]);
const ROLES: RoleConfig = {
  reader: { tools: ['list_payments', 'get_balance'] },
  writer: { inherits: ['reader'], tools: ['create_customer'] },
  admin: '*',
};
const TOOLS = ['list_payments', 'get_balance', 'create_customer', 'flaky_export', 'broken_export'];
// One content key for both sides, so a hashed name is the same hash on both.
const CONTENT = testRing();
const PRINCIPAL_RING = testRing();

interface Side {
  readonly gate: Gate;
  readonly engine: MCPackEngine;
  readonly store: MemoryStateStore;
}

function side(recordsEvidence: boolean, store: MemoryStateStore = createMemoryStateStore()): Side {
  const tools: BuildToolDefinition[] = TOOLS.map((name) => ({
    name,
    inputSchema: { type: 'object' },
    handler: () => {
      if (name === 'broken_export') throw new Error('export broke');
      return name === 'flaky_export' ? { content: [{ type: 'text', text: 'export failed' }], isError: true } : `ran ${name}`;
    },
  }));
  const { backend, toolDefinitions } = createBuildBackend(tools);
  const roles = snapshotRoleConfig(ROLES, TOOLS, { mode: 'enforce', allowAll: false });
  const engine = new MCPackEngine(toolDefinitions, { roles });
  const gate = createGate({
    mode: 'enforce',
    engine,
    roles,
    roleOf: (principal) => ROLE_BY_SUBJECT.get(principal.subject),
    backend,
    toolNames: new Set(TOOLS),
    serverInfo: { name: 'no-evidence', version: '0.0.0' },
    store,
    contentKey: () => CONTENT,
    principalKey: () => PRINCIPAL_RING,
    recordsEvidence,
  });
  cleanups.push(() => {
    gate.destroy();
    engine.destroy();
  });
  return { gate, engine, store };
}

const UNKNOWN_HOLD = `hold_${'A'.repeat(32)}`;
/** What a caller sees, without the per-decision IDs and times. */
const plain = (text: string): string => text.replace(/\b(dec|pln|plan)_[A-Za-z0-9_-]+/g, '$1_<id>');

/**
 * Every kind of decision a role-only deployment can reach, in order; the
 * answers, as a caller sees them.
 */
async function script(s: Side): Promise<unknown[]> {
  const answers: unknown[] = [];
  const call = async (principal: Principal | null, name: string, args: unknown, operationId?: string): Promise<void> => {
    const result = await s.gate.callTool(principal, name, args, signal(), operationId === undefined ? undefined : { operationId });
    answers.push([plain(textOf(result)), result.isError === true]);
  };
  // Calls: direct, through call_tool, a tool error, a handler that throws (both completed calls, 19-11).
  await call(ALICE, 'list_payments', {});
  await call(ALICE, 'call_tool', { name: 'get_balance', arguments: {} });
  await call(CAROL, 'flaky_export', {});
  await call(CAROL, 'broken_export', {});
  // Denials: the role, an unknown name and a reserved one (hashed), no role, arguments refused at stage 5.
  await call(ALICE, 'create_customer', {});
  await call(ALICE, 'no_such_tool', {});
  await call(ALICE, 'call_tool', { name: 'search_tools', arguments: {} });
  await call(MALLORY, 'list_payments', {});
  await call(ALICE, 'list_payments', 'not an object');
  // No event: no principal, a check-back, a malformed call_tool, a raw-scan refusal, declare_intent either way.
  await call(null, 'list_payments', {});
  await call(ALICE, 'list_payments', { hold_id: UNKNOWN_HOLD });
  await call(ALICE, 'call_tool', { nope: true });
  await s.gate.scanRefused(ALICE, 'duplicate_key');
  const declared = await s.gate.callTool(ALICE, 'declare_intent', { goal: 'read payments', tools: ['list_payments'], expires_in_seconds: 600 }, signal());
  answers.push((JSON.parse(textOf(declared)) as { status: string }).status);
  await call(ALICE, 'declare_intent', { goal: 1 });
  // An operation MCPack names: a call, its operation kept; the retry is answered from it, no second call.
  await call(BOB, 'create_customer', {}, 'op-1');
  await call(BOB, 'create_customer', {}, 'op-1');
  // An approver and an operator on a hold that can't exist here: refused.
  answers.push(await s.gate.approvals.decide(BOB, UNKNOWN_HOLD, { decision: 'approve', statementDigest: 'sha384:00' }));
  answers.push(await s.gate.approvals.act(BOB, UNKNOWN_HOLD, { action: 'settle_done', executionId: 'x', statementDigest: 'sha384:00' }));
  // A search is no decision: in memory either way.
  await s.engine.searchTools({ query: 'payments' }, { role: 'reader', owner: ALICE.quotaKey });
  return answers;
}

/** A snapshot without its times. */
function untimed(snap: AnalyticsSnapshot): unknown {
  for (const list of [snap.calls, snap.denials, snap.searches, snap.misses]) {
    for (const event of list) expect(typeof event.ts).toBe('number');
  }
  const drop = <T extends { ts: number }>(list: T[]) => list.map(({ ts: _ts, ...rest }) => rest);
  return { calls: drop(snap.calls), denials: drop(snap.denials), searches: drop(snap.searches), misses: drop(snap.misses), summary: snap.summary };
}

describe('ND-1, ND-2: a role-only gate builds and writes no evidence, and its analytics are the same', () => {
  it('ND-2: the same scripted run with and without evidence: the same answers, calls, denials and summaries, for every role', async () => {
    const on = side(true);
    const off = side(false);
    const builtBefore = built();
    const onAnswers = await script(on);
    const builtOn = built() - builtBefore;
    const offAnswers = await script(off);
    const builtOff = built() - builtBefore - builtOn;

    expect(offAnswers).toEqual(onAnswers);
    expect(offAnswers.slice(12)).toEqual([
      'approved',
      [expect.stringContaining('decision dec_<id>'), true],
      ['ran create_customer', false],
      ['ran create_customer', false],
      { ok: false, reason: 'not_found' },
      { ok: false, reason: 'not_found' },
    ]);
    for (const role of [undefined, 'reader', 'writer', 'admin']) {
      const options = role === undefined ? undefined : { role };
      expect(untimed(off.engine.getAnalytics(options)), role).toEqual(untimed(on.engine.getAnalytics(options)));
    }
    // What that is (19-11's meaning), in order.
    const snap = off.engine.getAnalytics();
    expect(snap.calls.map((e) => [e.tool, e.role])).toEqual([
      ['list_payments', 'reader'],
      ['get_balance', 'reader'],
      ['flaky_export', 'admin'],
      ['broken_export', 'admin'],
      ['create_customer', 'writer'],
    ]);
    expect(snap.denials.map((e) => [e.tool.startsWith('hmac-sha384:') ? 'hashed' : e.tool, e.role])).toEqual([
      ['create_customer', 'reader'],
      ['hashed', 'reader'],
      ['hashed', 'reader'],
      ['list_payments', ''],
      ['list_payments', 'reader'],
    ]);
    expect(snap.denials[1]!.tool).toMatch(new RegExp(`^hmac-sha384:${CONTENT.active.id}:[0-9a-f]{96}$`));
    expect(snap.searches.map((e) => e.query)).toEqual(['payments']);

    // ND-1: with evidence, records of every kind; without, none built and none written, but the state is kept.
    const phases = new Set((await recordsIn(on.store)).map((r) => r.phase));
    expect([...phases].sort()).toEqual(['approval', 'authorized', 'completed', 'dead_letter', 'denied', 'plan']);
    expect(builtOn).toBeGreaterThan(0);
    expect(builtOff).toBe(0);
    expect(await keysOf(off.store, EVIDENCE_PREFIX)).toEqual([]);
    expect(await keysOf(off.store, 'op/')).toHaveLength(1);
    expect(await keysOf(off.store, 'plan/')).toHaveLength(1);
    expect(await keysOf(off.store, 'op/')).toHaveLength((await keysOf(on.store, 'op/')).length);
  });

  it('ND-1: the decisions are counted as before (§8 decisions), with no record behind them', async () => {
    const on = side(true);
    const off = side(false);
    await script(on);
    await script(off);
    expect(off.gate.decisionMetrics()).toEqual(on.gate.decisionMetrics());
    expect(off.gate.recordMetrics()).toEqual({ truncatedFacts: 0, recordTooLargeAtHold: 0, recordTooLargeAtDecision: 0 });
  });

  it('ND-1: a declare_intent flood past the default admission burst: the same answers and plan metrics, plans kept, no record built', async () => {
    const on = side(true);
    const off = side(false);
    const flood = async (s: Side): Promise<string[]> => {
      const out: string[] = [];
      for (let i = 0; i < 25; i += 1) {
        const declared = await s.gate.callTool(BOB, 'declare_intent', { goal: `plan ${i}`, tools: ['create_customer'], expires_in_seconds: 600 }, signal());
        out.push(plain(textOf(declared)).replace(/"expires_at":"[^"]+"/, ''));
      }
      return out;
    };
    const onAnswers = await flood(on);
    const builtBefore = built();
    const offAnswers = await flood(off);
    expect(built() - builtBefore).toBe(0);
    expect(offAnswers).toEqual(onAnswers);
    expect(offAnswers.filter((a) => a.startsWith('Plan denied.'))).not.toHaveLength(0);
    expect(off.gate.planMetrics()).toEqual(on.gate.planMetrics());
    expect(off.gate.planMetrics().refusals).toMatchObject({ 'plan.rate_limit': expect.any(Number) });
    expect(await keysOf(off.store, 'plan/')).toHaveLength((await keysOf(on.store, 'plan/')).length);
    expect(await keysOf(off.store, EVIDENCE_PREFIX)).toEqual([]);
    expect(off.engine.getAnalytics().calls).toEqual([]);
  });
});

async function recordsIn(store: StateStore): Promise<CallerEvidenceRecord[]> {
  const out: CallerEvidenceRecord[] = [];
  for await (const [, entry] of store.scan(EVIDENCE_PREFIX)) out.push(entry.value as CallerEvidenceRecord);
  return out;
}

// ─── Through the public entry points ─────────────────────────────────────────

describe('ND-1, ND-6: role-only deployments built by createMCPackServer and mcpack()', () => {
  const TOOL = { name: 'echo', description: 'Echo', inputSchema: { type: 'object' as const, properties: {} } };
  const roles = { agent: { tools: ['echo'] } };

  /** Serve on stdio; call echo twice and an unknown name once; the deployment's own store. */
  async function served(make: () => Promise<Awaited<ReturnType<typeof createMCPackServer>>>) {
    const before = created.stores.length;
    const builtBefore = built();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const surface = await make();
    cleanups.push(() => surface.handle.destroy());
    const store = created.stores[before]!;
    const pair = createStdioPair();
    const conn = await surface.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
    const client = new Client({ name: 'nd', version: '1.0.0' });
    await client.connect(pair.client as never);
    cleanups.push(async () => {
      await client.close();
      await conn.close();
    });
    expect(await client.callTool({ name: 'echo', arguments: {} })).toMatchObject({ content: [{ type: 'text', text: 'ok' }] });
    expect(await client.callTool({ name: 'echo', arguments: {} })).toMatchObject({ content: [{ type: 'text', text: 'ok' }] });
    expect(await client.callTool({ name: 'nope', arguments: {} })).toMatchObject({ isError: true });
    return { surface, store, built: built() - builtBefore };
  }

  it.each([
    ['createMCPackServer', () => createMCPackServer({ name: 'b', version: '1.0.0', tools: [{ ...TOOL, handler: () => 'ok' }], roles, defaultRole: 'agent' })],
    [
      'mcpack()',
      () => {
        const server = new Server({ name: 'wrapped', version: '1.0.0' }, { capabilities: { tools: {} } });
        server.setRequestHandler('tools/list', async () => ({ tools: [TOOL] }));
        server.setRequestHandler('tools/call', async () => ({ content: [{ type: 'text', text: 'ok' }] }));
        return mcpack(server, { roles, defaultRole: 'agent' });
      },
    ],
  ] as const)('ND-1 (%s): no record built or written; getAnalytics() counts the calls and the denial; metrics (ND-6)', async (_name, make) => {
    const { surface, store, built: count } = await served(make);
    expect(count).toBe(0);
    expect(await keysOf(store, EVIDENCE_PREFIX)).toEqual([]);
    const snap = surface.handle.getAnalytics();
    expect(snap.calls.map((e) => [e.tool, e.role])).toEqual([
      ['echo', 'agent'],
      ['echo', 'agent'],
    ]);
    expect(snap.denials).toHaveLength(1);
    expect(snap.denials[0]).toMatchObject({ role: 'agent', tool: expect.stringMatching(/^hmac-sha384:/) });
    expect(snap.summary.byRole['agent']).toMatchObject({ callCount: 2, denialCount: 1 });
    // ND-6 (§8): what isn't configured is null; the decisions are counted; nothing was recorded.
    const metrics = surface.handle.metrics();
    expect(metrics.journal).toBeNull();
    expect(metrics.evidence).toBeNull();
    expect(metrics.decisions).toEqual({ allowed: 2, denied: 1, held: 0, refusedD9: 0, refusedClock: 0, wouldDeny: 0, wouldHold: 0 });
    expect(metrics.records).toEqual({ sizeP99Bytes: 0, nearCap: 0, truncatedFacts: 0, recordTooLargeAtHold: 0, recordTooLargeAtDecision: 0 });
  });
});

// ─── ND-3: who keeps evidence ────────────────────────────────────────────────

describe('ND-3: a journal (or an injected store in its place), a rulebook or a risk engine keeps evidence', () => {
  const tools: BuildToolDefinition[] = [{ name: 'echo', inputSchema: { type: 'object' }, handler: () => 'ok' }];
  const input = (store?: StateStore) => ({ ...createBuildBackend(tools), serverInfo: { name: 'nd3', version: '1' }, ...(store === undefined ? {} : { store }) });
  const allow: RiskEngine = {
    name: 'allow', version: '1',
    evaluateCall: (ctx) => ({ decisionId: ctx.decisionId, policyHash: ctx.policyHash, outcome: 'allow', rulesFired: [], scores: {}, engine: { name: 'allow', version: '1' } }),
  };

  it('ND-3: recordsEvidence is false only without all four; the store of an injected-store deployment gets the records as before', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const roleOnly = assembleEnforcing({ allowAll: true }, input());
    cleanups.push(() => roleOnly.handle.destroy());
    expect(roleOnly.recordsEvidence).toBe(false);

    const store = createTestMemoryStateStore();
    const injected = await startAssembled(assembleEnforcing({ allowAll: true }, input(store)));
    cleanups.push(() => injected.handle.destroy());
    expect(injected.recordsEvidence).toBe(true);
    expect(textOf(await injected.gate.callTool(injected.stdioPrincipal, 'echo', {}, signal()))).toBe('ok');
    expect((await recordsIn(store)).map((r) => [r.phase, r.tool, r.rulesFired])).toEqual([
      ['authorized', 'echo', []],
      ['completed', 'echo', []],
    ]);
    expect(injected.handle.getAnalytics().calls.map((e) => e.tool)).toEqual(['echo']);

    const withEngine = assembleEnforcing({ allowAll: true, riskEngine: allow }, input(createTestMemoryStateStore()));
    cleanups.push(() => withEngine.handle.destroy());
    expect(withEngine.recordsEvidence).toBe(true);
  });

  it('ND-3: the startup notice is said for a role-only deployment, as the board decided (Q1 (b))', async () => {
    const { NO_JOURNAL_NOTICE } = await import('../src/serve.js');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.resetModules();
    const fresh = await import('../src/serve.js');
    const injected = await fresh.startAssembled(fresh.assemble({ allowAll: true }, input(createTestMemoryStateStore())));
    cleanups.push(() => injected.handle.destroy());
    expect(warn.mock.calls.filter(([line]) => line === NO_JOURNAL_NOTICE)).toHaveLength(0);
    const roleOnly = await fresh.startAssembled(fresh.assemble({ allowAll: true }, input()));
    cleanups.push(() => roleOnly.handle.destroy());
    expect(warn.mock.calls.filter(([line]) => line === NO_JOURNAL_NOTICE)).toHaveLength(1);
  });
});

// ─── ND-4: the store without evidence ────────────────────────────────────────

describe('ND-4: withoutEvidence leaves evidence records out and keeps the rest of the batch', () => {
  function recorder() {
    const memory = createMemoryStateStore();
    const seen: CommitBatch[] = [];
    const inner: StateStore = Object.assign(
      {
        durability: memory.durability,
        sharing: memory.sharing,
        open: () => memory.open(),
        getMany: memory.getMany,
        get: memory.get,
        scan: memory.scan,
        close: () => memory.close(),
        commit: (batch: CommitBatch, opts?: Parameters<StateStore['commit']>[1]) => {
          seen.push(batch);
          return memory.commit(batch, opts);
        },
      },
      { clock: memory.clock },
    );
    return { memory, inner, seen };
  }

  it('ND-4: evidence keys and their expect: 0 are dropped; state, outbox entries, expects and notAfter are kept', async () => {
    const { memory, inner, seen } = recorder();
    const store = withoutEvidence(inner);
    expect(takesEvidence(store)).toBe(false);
    expect(takesEvidence(inner)).toBe(true);
    expect(takesEvidence(memory)).toBe(true);
    expect((store as unknown as { clock: unknown }).clock).toBe(memory.clock);
    expect([store.durability, store.sharing]).toEqual(['memory', 'process']);

    const mixed: CommitBatch = {
      expect: { 'evidence/a': 0, 'op/x': 0, 'outbox/1': 0 },
      put: { 'evidence/a': { phase: 'authorized' }, 'op/x': { v: 1 }, 'outbox/1': { type: 'hold.created' }, 'evidence/b': { phase: 'completed' } },
      notAfter: Number.MAX_SAFE_INTEGER,
    };
    expect(await store.commit(mixed)).toEqual({ ok: true });
    expect(seen[0]).toEqual({ expect: { 'op/x': 0, 'outbox/1': 0 }, put: { 'op/x': { v: 1 }, 'outbox/1': { type: 'hold.created' } }, notAfter: Number.MAX_SAFE_INTEGER });
    // Only evidence: an empty batch, which still checks nothing and writes nothing.
    expect(await store.commit({ put: { 'evidence/c': {} } })).toEqual({ ok: true });
    expect(seen[1]).toEqual({ expect: {}, put: {} });
    // A batch without evidence is passed on as it is.
    const plainBatch: CommitBatch = { expect: { 'op/x': 1 }, put: { 'op/x': { v: 2 } } };
    expect(await store.commit(plainBatch)).toEqual({ ok: true });
    expect(seen[2]).toBe(plainBatch);
    // Reads go to the store.
    expect(await store.get('op/x')).toEqual({ version: 3, value: { v: 2 } });
    expect(await keysOf(store)).toEqual(['op/x', 'outbox/1']);
    expect(await store.open()).toMatchObject({ records: 2 });
    await store.close();
    await expect(memory.get('op/x')).rejects.toThrow('closed');
    // No clock, none kept.
    const bare: StateStore = { ...inner };
    Reflect.deleteProperty(bare, 'clock');
    expect('clock' in withoutEvidence(bare)).toBe(false);
  });
});

// ─── ND-5: the fast path, and who may run without evidence ───────────────────

describe('ND-5: the P1-5 fast path without evidence; the gate refuses it with a rulebook or a risk engine', () => {
  const PRINCIPAL = testPrincipal({ subject: 'p' });

  it('ND-5: without evidence, a call with nothing to reserve skips stage 9\'s hook; with an operation ID, the hook still runs', async () => {
    for (const recordsEvidence of [undefined, false] as const) {
      const reserve = vi.fn(() => true as const);
      const dispatched: StagedCall[] = [];
      const run = createPipeline({
        mode: 'enforce',
        schemas: new Map([['free', {}]]),
        isVisible: () => true,
        hooks: { reserve },
        now: () => 5,
        dispatch: async (call) => {
          dispatched.push(call);
          return { content: [{ type: 'text', text: 'ran' }] };
        },
        ...(recordsEvidence === undefined ? {} : { recordsEvidence }),
      });
      const base = { principal: PRINCIPAL, role: 'r', tool: 'free', args: { a: 1 }, signal: signal() };
      expect(await run({ ...base, decisionId: 'dec_1' })).toMatchObject({ stage: 9, outcome: 'allow', rulesFired: [] });
      expect(reserve).toHaveBeenCalledTimes(recordsEvidence === false ? 0 : 1);
      expect(dispatched[0]!.argsAsSent).toBe(true);
      // An operation ID leaves the fast path: its operation is kept, so stage 9's hook runs either way.
      expect(await run({ ...base, decisionId: 'dec_2', operationId: 'op-1' })).toMatchObject({ stage: 9, outcome: 'allow' });
      expect(reserve).toHaveBeenCalledTimes(recordsEvidence === false ? 1 : 2);
    }
  });

  it('ND-5: the quotas over a store without evidence build none: a call with nothing to reserve just runs; an operation is kept, unrecorded', async () => {
    const memory = createMemoryStateStore();
    const ring = testRing();
    const quotas = createQuotas({ store: withoutEvidence(memory), contentKey: () => ring, rulebook: undefined, policyHash: NO_RULEBOOK_POLICY_HASH });
    const staged = (decisionId: string, operationId: string): StagedCall =>
      Object.freeze({ decisionId, principal: PRINCIPAL, role: 'r', tool: 'free', args: {}, canonicalArgs: '{}', measure: 1, plan: undefined, now: 5, operationId });
    const builtBefore = built();
    expect(await quotas.hooks.reserve!(staged('dec_1', 'dec_1'))).toBe(true);
    const reserved = await quotas.hooks.reserve!(staged('dec_2', 'op-2'));
    expect(reserved).toMatchObject({ kind: 'reserved' });
    if (typeof reserved !== 'object' || reserved.kind !== 'reserved') throw new Error('unreachable');
    expect(await reserved.settle({ kind: 'result', result: { content: [{ type: 'text', text: 'done' }] } })).toEqual({ content: [{ type: 'text', text: 'done' }] });
    expect(built() - builtBefore).toBe(0);
    const ops = await keysOf(memory, 'op/');
    expect(ops).toHaveLength(1);
    expect((await memory.get<{ status: string }>(ops[0]!))!.value.status).toBe('completed');
    expect(await keysOf(memory, EVIDENCE_PREFIX)).toEqual([]);
  });

  it('ND-5: a gate with a rulebook or a risk engine refuses to run without evidence', () => {
    const { backend, toolDefinitions } = createBuildBackend([{ name: 'echo', inputSchema: { type: 'object' }, handler: () => 'ok' }]);
    const engine = new MCPackEngine(toolDefinitions, { roles: undefined });
    cleanups.push(() => engine.destroy());
    const base = { engine, roles: undefined, roleOf: () => undefined, backend, toolNames: new Set(['echo']), serverInfo: { name: 'nd5', version: '0' } };
    const risk: RiskEngine = { name: 'r', version: '1', evaluateCall: () => { throw new Error('unused'); } };
    const refusal = 'MCPack: internal: a gate with a rulebook or a risk engine keeps evidence (D-19-04).';
    expect(() => createGate({ mode: 'enforce', ...base, rulebook: { tools: {} } as unknown as NormalisedRulebook, recordsEvidence: false })).toThrow(refusal);
    expect(() => createGate({ mode: 'enforce', ...base, riskEngine: risk, recordsEvidence: false })).toThrow(refusal);
  });
});

// ─── ND-7: memory, and the clock alarm ───────────────────────────────────────

describe('ND-7: a role-only store holds no evidence, however many calls; the clock alarm records nothing', () => {
  it('ND-7: 300 calls leave the role-only store empty, where the evidence-keeping twin holds two records a call', async () => {
    const off = side(false);
    const on = side(true);
    for (let i = 0; i < 300; i += 1) {
      await off.gate.callTool(ALICE, 'list_payments', { i }, signal());
      await on.gate.callTool(ALICE, 'list_payments', { i }, signal());
    }
    expect(await off.store.open()).toMatchObject({ records: 0 });
    expect(await on.store.open()).toMatchObject({ records: 600 });
    expect(off.engine.getAnalytics().calls).toHaveLength(300);
  });

  it('ND-7: the clock alarm without evidence: the warnings, the metrics, no record', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let wall = 100_000;
    const store = createMemoryStateStore({ clock: createGateClock({ wall: () => wall }) });
    const off = side(false, store);
    const builtBefore = built();
    off.gate.now();
    wall = 0;
    off.gate.now();
    wall = 200_000;
    off.gate.now();
    expect(off.gate.clockMetrics()).toMatchObject({ alarms: 1, active: false });
    expect(warn.mock.calls.map(([line]) => String(line).slice(0, 26))).toEqual(['MCPack: clock alarm: the s', 'MCPack: clock alarm cleare']);
    await new Promise((resolve) => setImmediate(resolve));
    expect(built() - builtBefore).toBe(0);
    expect(await keysOf(store)).toEqual([]);
  });
});

// ─── ND-8: a result's _meta without evidence (21A-24a) ───────────────────────

describe('ND-8 (21A-24a): without evidence a result\'s _meta is filtered too (contracts draft 3.7, MT-7)', () => {
  /** The tool's answer: removed keys of each class beside kept ones, in the result's, a part's and a resource's `_meta`. */
  const answer = (): CallToolResult => ({
    content: [
      { type: 'text', text: 'listed', _meta: { 'mcp/www_authenticate': 'Bearer realm="x"', 'example.com/k': 'part' } },
      { type: 'resource', resource: { uri: 'file:///list.txt', text: 'list', _meta: { 'mcpack/execution-id': 'exe_forged', www_authenticate: 'y', keep: 1 } } },
    ],
    structuredContent: { 'mcp/www_authenticate': 'the tool\'s data' },
    _meta: { 'io.modelcontextprotocol/related-task': { taskId: 't' }, 'x/WWW-Authenticate': 'z', 'example.com/region': 'eu' },
  });
  const FILTERED: CallToolResult = {
    content: [
      { type: 'text', text: 'listed', _meta: { 'example.com/k': 'part' } },
      { type: 'resource', resource: { uri: 'file:///list.txt', text: 'list', _meta: { keep: 1 } } },
    ],
    structuredContent: { 'mcp/www_authenticate': 'the tool\'s data' },
    _meta: { 'example.com/region': 'eu' },
  };

  it.each(['enforce', 'watch'] as const)('ND-8 (%s): a role-only gate dispatches with no settler and the result is filtered, directly and through call_tool; nothing is built or stored', async (mode) => {
    const ran: string[] = [];
    const { backend, toolDefinitions } = createBuildBackend([
      { name: 'list_payments', inputSchema: { type: 'object' }, handler: () => (ran.push('list_payments'), answer()) },
    ]);
    const roles = snapshotRoleConfig({ reader: { tools: ['list_payments'] } }, ['list_payments'], { mode, allowAll: false });
    const engine = new MCPackEngine(toolDefinitions, { roles });
    const store = createMemoryStateStore();
    const gate = createGate({
      engine, roles, roleOf: () => 'reader', backend, toolNames: new Set(['list_payments']), mode,
      serverInfo: { name: 'nd8', version: '0' }, store, contentKey: () => CONTENT, principalKey: () => PRINCIPAL_RING, recordsEvidence: false,
    });
    cleanups.push(() => {
      gate.destroy();
      engine.destroy();
    });
    const builtBefore = built();
    expect(await gate.callTool(ALICE, 'list_payments', {}, signal())).toEqual(FILTERED);
    expect(await gate.callTool(ALICE, 'call_tool', { name: 'list_payments', arguments: {} }, signal())).toEqual(FILTERED);
    expect(ran).toEqual(['list_payments', 'list_payments']);
    expect(built() - builtBefore).toBe(0);
    expect(await keysOf(store)).toEqual([]);
    // Counted as completed calls from the dispatch, as without evidence (19-11).
    expect(engine.getAnalytics().calls).toHaveLength(2);
  });

  it('ND-8: a role-only deployment through createMCPackServer, over stdio: the client gets the result filtered', async () => {
    const surface = await createMCPackServer({
      name: 'nd8', version: '1.0.0', allowAll: true,
      tools: [{ name: 'list_payments', inputSchema: { type: 'object' }, handler: () => answer() }],
    });
    cleanups.push(() => surface.handle.destroy());
    const pair = createStdioPair();
    const served = await surface.serveStdio({ input: pair.serverInput, output: pair.serverOutput });
    const client = new Client({ name: 'nd8', version: '1.0.0' });
    await client.connect(pair.client);
    cleanups.push(async () => {
      await client.close();
      await served.close();
    });
    expect(await client.callTool({ name: 'list_payments', arguments: {} })).toEqual(FILTERED);
    expect(surface.handle.metrics().evidence).toBeNull();
  });
});
