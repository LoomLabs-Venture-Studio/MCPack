/**
 * The analytics view (19-11; D-19-33; REQ-v2-analytics-view; board Q6a):
 * getAnalytics()'s calls and denials read from evidence records.
 *
 * - The mapping, record by record, with 19-05's conventions: a check-back,
 *   a malformed call_tool and a raw-scan refusal are `denied` records but no
 *   denial; a refused declare_intent is a `plan` record; `tool: ''` is on
 *   approval records; a call is a completed allowed call.
 * - The bounded list and the store wrapper (when a commit counts).
 * - AN-1: calls and denials equal the evidence records of a scripted run,
 *   in memory and through the journal.
 * - AN-2: role scoping (DEC-v11-09-02) is unchanged on the new source.
 * - AN-3: records another store instance wrote on the same journal join the
 *   view when applied as catch-up reads them.
 * - AN-4: an unknown tool's denial shows its keyed hash, never the name, and
 *   no query text is in any journal record.
 */
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createBuildBackend } from '../src/backend.js';
import type { BuildToolDefinition } from '../src/backend.js';
import { MCPackEngine } from '../src/core.js';
import { ANALYTICS_VIEW_MAX_EVENTS, createAnalyticsView, usageEventOf } from '../src/evidence/analytics-view.js';
import type { UsageEvent } from '../src/evidence/analytics-view.js';
import { CALL_TOOL_SHAPE_ERROR, createGate } from '../src/gate.js';
import type { Gate } from '../src/gate.js';
import { createFileOps } from '../src/journal/fileops.js';
import { JOURNAL_FILE } from '../src/journal/file-store.js';
import type { JournalRecord } from '../src/journal/format.js';
import { inspectJournal } from '../src/journal/recover.js';
import type { DeploymentKeysConfig } from '../src/keys/provider.js';
import { loadManifest, manifestToolEntry } from '../src/manifest/manifest.js';
import { snapshotRoleConfig } from '../src/roles.js';
import type { Rulebook } from '../src/rulebook/types.js';
import { startAssembled } from '../src/serve.js';
import { assembleEnforcing } from './support/enforce.js';
import type { Assembled } from '../src/serve.js';
import { createGateClock, createMemoryStateStore } from '../src/state/memory-store.js';
import { buildCallerEvidence, buildClockEvidence, buildGateEvidence, EVIDENCE_PREFIX, withRecords } from '../src/state/records.js';
import type { CallerEvidenceInput } from '../src/state/records.js';
import type { CallerEvidenceRecord, CommitOptions, CommitResult, EvidenceRecord, StateStore } from '../src/state/store.js';
import type { Principal } from '../src/contracts.js';
import type { AnalyticsSnapshot, MCPackConfig, RoleConfig } from '../src/types.js';
import { connectGate, testPrincipal } from './support/gate-harness.js';
import type { GateClient } from './support/gate-harness.js';

// ─── Fixtures ────────────────────────────────────────────────────────────────

const POLICY = `sha384:${'b'.repeat(96)}` as const;
const PSEUDONYM = `hmac-sha384:p1:${'a'.repeat(96)}` as const;
const HASHED = `hmac-sha384:c1:${'c'.repeat(96)}` as const;

/** A caller record (19-FORMAT-DRAFT §3.2) through the signed builder; `over` changes any field. */
function caller(over: Partial<CallerEvidenceInput> = {}): CallerEvidenceRecord {
  return buildCallerEvidence({
    ts: 1_765_270_000_123,
    phase: 'completed',
    decisionId: `dec_${randomBytes(6).toString('hex')}`,
    principalKey: PSEUDONYM,
    role: 'support-agent',
    tool: 'refund_payment',
    argHash: null,
    outcome: 'allow',
    rulesFired: [],
    planId: null,
    holdId: null,
    policyHash: POLICY,
    facts: null,
    ...over,
  } as CallerEvidenceInput) as CallerEvidenceRecord;
}

/** A journal envelope around an evidence record, as recovery and catch-up read them. */
const envelope = (record: EvidenceRecord): JournalRecord => ({ v: 0, kind: 'evidence', record }) as unknown as JournalRecord;

const signal = (): AbortSignal => new AbortController().signal;

const textOf = (result: { content?: unknown }): string =>
  ((result.content as { type: string; text?: string }[] | undefined) ?? []).map((c) => c.text ?? '').join('');

/** What 19-RESEARCH §8 says each record is, restated independently of the view. */
function expectedOf(records: readonly EvidenceRecord[]): { calls: [string, string, number][]; denials: [string, string, number][] } {
  const calls: [string, string, number][] = [];
  const denials: [string, string, number][] = [];
  for (const r of records) {
    if (!('principalKey' in r) || typeof r.tool !== 'string') continue;
    if (r.phase === 'completed' && r.outcome === 'allow') calls.push([r.tool, r.role ?? '', r.ts]);
    if (r.phase === 'denied' && !r.rulesFired.includes('hold.check_back') && !r.rulesFired.includes('call_tool.shape')) {
      denials.push([r.tool, r.role ?? '', r.ts]);
    }
  }
  return { calls, denials };
}

const triples = (snap: AnalyticsSnapshot) => ({
  calls: snap.calls.map((e) => [e.tool, e.role, e.ts] as [string, string, number]),
  denials: snap.denials.map((e) => [e.tool, e.role, e.ts] as [string, string, number]),
});

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
const clients: GateClient[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

// ─── The mapping ─────────────────────────────────────────────────────────────

describe('usageEventOf: what each evidence record is', () => {
  it('a completed allowed call is a call: the tool, the role and the record time, nothing else', () => {
    const event = usageEventOf(caller({ facts: { target: 'inv_2291' } as never, argHash: `hmac-sha384:c1:${'d'.repeat(96)}`, planId: 'pln_1', holdId: 'hold_1' }));
    expect(event).toEqual({ type: 'call', tool: 'refund_payment', role: 'support-agent', ts: 1_765_270_000_123 });
    // Privacy: no pseudonym, argument hash, facts or IDs on the event.
    expect(Object.keys(event!).sort()).toEqual(['role', 'tool', 'ts', 'type']);
  });

  it('21A-05: toolError changes nothing: an allowed completed record is a call whatever it says, a late tool error included, and the event carries no flag; a deny one is still no call', () => {
    for (const rule of ['quota.completed', 'quota.completed_late', 'hold.failed']) {
      const event = usageEventOf(caller({ rulesFired: [rule], toolError: true }));
      expect(event).toEqual({ type: 'call', tool: 'refund_payment', role: 'support-agent', ts: 1_765_270_000_123 });
      expect(usageEventOf(caller({ rulesFired: [rule] }))).toEqual(event);
    }
    expect(usageEventOf(caller({ outcome: 'deny', rulesFired: ['quota.failed'], toolError: true }))).toBeUndefined();
  });

  it('a completed record with outcome deny is no call (a failed side-effect-free call, a run refused at run time, an operator release)', () => {
    for (const rule of ['quota.failed', 'hold.refused', 'quota.operator_release']) {
      expect(usageEventOf(caller({ outcome: 'deny', rulesFired: [rule] }))).toBeUndefined();
    }
  });

  it('a denied record is a denial, with the tool as recorded: a hashed name stays hashed', () => {
    expect(usageEventOf(caller({ phase: 'denied', outcome: 'deny', rulesFired: ['role.not_visible'] }))).toEqual({
      type: 'denial', tool: 'refund_payment', role: 'support-agent', ts: 1_765_270_000_123,
    });
    expect(usageEventOf(caller({ phase: 'denied', outcome: 'deny', rulesFired: ['tool.unknown'], tool: HASHED, toolBytes: 22 } as never))).toEqual({
      type: 'denial', tool: HASHED, role: 'support-agent', ts: 1_765_270_000_123,
    });
    // Every other refusal of a named tool is a denial too: plans, quotas, the clock, the journal.
    for (const rule of ['plan.required', 'quota.window', 'clock.unavailable', 'journal.durable_timeout', 'record_too_large']) {
      expect(usageEventOf(caller({ phase: 'denied', outcome: 'deny', rulesFired: [rule] }))?.type).toBe('denial');
    }
  });

  it('no role is the empty string, as v1.1 recorded it', () => {
    expect(usageEventOf(caller({ role: null }))?.role).toBe('');
    expect(usageEventOf(caller({ phase: 'denied', outcome: 'deny', role: null, rulesFired: ['role.not_visible'] }))?.role).toBe('');
  });

  it('19-05 conventions: a check-back, a malformed call_tool and a raw-scan refusal are denied records but no denial', () => {
    expect(usageEventOf(caller({ phase: 'denied', outcome: 'deny', rulesFired: ['hold.check_back'] }))).toBeUndefined();
    expect(usageEventOf(caller({ phase: 'denied', outcome: 'deny', tool: 'call_tool', rulesFired: ['call_tool.shape'] }))).toBeUndefined();
    expect(usageEventOf(caller({ phase: 'denied', outcome: 'deny', tool: null, rulesFired: ['raw_scan.duplicate_key'] } as never))).toBeUndefined();
  });

  it('19-05 conventions: a refused declare_intent is a plan record, and tool "" is on approval records: neither is an event', () => {
    expect(usageEventOf(caller({ phase: 'plan', outcome: 'deny', tool: 'declare_intent', rulesFired: ['plan.invalid'] }))).toBeUndefined();
    expect(usageEventOf(caller({ phase: 'plan', outcome: 'allow', tool: 'declare_intent' }))).toBeUndefined();
    expect(usageEventOf(caller({ phase: 'approval', outcome: 'deny', tool: '', role: null, rulesFired: ['approval.unknown_hold'] }))).toBeUndefined();
    expect(usageEventOf(caller({ phase: 'dead_letter', outcome: 'deny', tool: '', role: null, rulesFired: ['dead_letter.unknown_hold'] }))).toBeUndefined();
  });

  it('records about a call that are not its outcome are no event: authorized, held, uncertain, expired, approval, dead_letter', () => {
    for (const phase of ['authorized', 'held', 'uncertain', 'expired', 'approval', 'dead_letter'] as const) {
      for (const outcome of ['allow', 'deny', 'hold'] as const) {
        expect(usageEventOf(caller({ phase, outcome })), `${phase}/${outcome}`).toBeUndefined();
      }
    }
  });

  it('gate records name no caller and no tool: no event', () => {
    const clock = buildClockEvidence({ clock: { event: 'raised', wall: 1, highWater: 2, stepMs: 1 }, policyHash: POLICY });
    const checkpoint = buildGateEvidence({
      ts: 1, phase: 'checkpoint', decisionId: 'cp_1', policyHash: POLICY, reason: 'first', nextHash: { alg: 'sha384', contentKeyId: 'c1', principalKeyId: 'p1' },
    });
    const gap = buildGateEvidence({ ts: 1, phase: 'gap', decisionId: 'gap_1', policyHash: POLICY, cause: 'torn_tail', lastGoodSeq: 3, discardedBytes: 10 });
    const start = buildGateEvidence({ ts: 1, phase: 'start', decisionId: 'wr_1', policyHash: POLICY, start: { mode: 'enforce', generation: 1, stdioServers: ['files'], declaration: [] } });
    for (const record of [clock, checkpoint, gap, start]) expect(usageEventOf(record)).toBeUndefined();
  });
});

// ─── The bounded list ────────────────────────────────────────────────────────

describe('the view keeps the last events', () => {
  const calls = (n: number, from = 0) => Array.from({ length: n }, (_, i) => envelope(caller({ tool: `t${from + i}` })));
  const tools = (events: readonly UsageEvent[]) => events.map((e) => e.tool);

  it('keeps 10,000 by default, evicting the oldest first', () => {
    expect(ANALYTICS_VIEW_MAX_EVENTS).toBe(10_000);
    const view = createAnalyticsView();
    view.applyJournal(calls(10_001));
    expect(view.size).toBe(10_000);
    const events = view.events();
    expect(events[0]!.tool).toBe('t1');
    expect(events[9_999]!.tool).toBe('t10000');
  });

  it('a full view stays in order as it wraps, more than once', () => {
    const view = createAnalyticsView(3);
    view.applyJournal(calls(2));
    expect(tools(view.events())).toEqual(['t0', 't1']);
    view.applyJournal(calls(5, 2));
    expect(tools(view.events())).toEqual(['t4', 't5', 't6']);
    view.applyJournal(calls(1, 7));
    expect(tools(view.events())).toEqual(['t5', 't6', 't7']);
    expect(view.size).toBe(3);
  });

  it('events() is a fresh array; clear() forgets everything', () => {
    const view = createAnalyticsView(2);
    view.applyJournal(calls(3));
    const events = view.events();
    events.length = 0;
    expect(view.size).toBe(2);
    view.clear();
    expect(view.size).toBe(0);
    expect(view.events()).toEqual([]);
    view.applyJournal(calls(1, 9));
    expect(tools(view.events())).toEqual(['t9']);
  });

  it('a non-positive or fractional bound clamps as AnalyticsStore does', () => {
    const one = createAnalyticsView(0);
    one.applyJournal(calls(3));
    expect(tools(one.events())).toEqual(['t2']);
    const two = createAnalyticsView(2.7);
    two.applyJournal(calls(3));
    expect(tools(two.events())).toEqual(['t1', 't2']);
  });

  it('applyJournal skips state, event and writer records and gate evidence', () => {
    const view = createAnalyticsView();
    const clock = buildClockEvidence({ clock: { event: 'cleared', wall: 1, highWater: 2, stepMs: 0 }, policyHash: POLICY });
    view.applyJournal([
      { v: 0, kind: 'state', seq: 1, key: 'k', value: 1, prev: POLICY, hash: POLICY } as unknown as JournalRecord,
      { v: 0, kind: 'event', seq: 2, event: { eventId: 'e' }, prev: POLICY, hash: POLICY } as unknown as JournalRecord,
      { v: 0, kind: 'writer', seq: 3 } as unknown as JournalRecord,
      envelope(clock),
      envelope(caller({ phase: 'denied', outcome: 'deny', rulesFired: ['role.not_visible'] })),
    ]);
    expect(view.events().map((e) => e.type)).toEqual(['denial']);
  });
});

// ─── The store wrapper ───────────────────────────────────────────────────────

/** A store whose commit answers `answer`; it records what it was given. */
function fakeStore(answer: (opts: CommitOptions | undefined) => Promise<CommitResult>, withClock = true) {
  const commits: { batch: unknown; opts: CommitOptions | undefined }[] = [];
  const clock = createGateClock();
  const base: StateStore = {
    durability: 'memory',
    sharing: 'process',
    open: async () => ({ records: 7 }) as never,
    getMany: async () => [],
    get: async () => ({ version: 1, value: 'v' }) as never,
    commit: (batch, opts) => {
      commits.push({ batch, opts });
      return answer(opts);
    },
    scan: async function* () {
      yield ['k', { version: 1, value: 'v' }] as const;
    },
    close: async () => undefined,
  };
  return { store: withClock ? Object.assign(base, { clock }) : base, commits, clock };
}

const completedBatch = () => withRecords({ put: { 'plan/x': 1 } }, { evidence: [caller()] });

describe('observe(): the records a commit writes join the view once it succeeds', () => {
  it('a successful commit adds its events before the caller resumes', async () => {
    const view = createAnalyticsView();
    const { store } = fakeStore(async () => ({ ok: true }));
    const result = await view.observe(store).commit(completedBatch());
    expect(result).toEqual({ ok: true });
    expect(view.events()).toEqual([{ type: 'call', tool: 'refund_payment', role: 'support-agent', ts: 1_765_270_000_123 }]);
  });

  it('a conflict, a refusal or a rejected commit adds nothing; the caller sees the store answer unchanged', async () => {
    const view = createAnalyticsView();
    for (const conflict of ['version:plan/x', 'record_too_large', 'journal.failed']) {
      const { store } = fakeStore(async () => ({ ok: false, conflict }) as CommitResult);
      expect(await view.observe(store).commit(completedBatch())).toEqual({ ok: false, conflict });
    }
    const failing = fakeStore(() => Promise.reject(new Error('disk gone')));
    await expect(view.observe(failing.store).commit(completedBatch())).rejects.toThrow('disk gone');
    expect(view.size).toBe(0);
  });

  it('a batch with no event goes to the store as it is, its options untouched', async () => {
    const view = createAnalyticsView();
    const { store, commits } = fakeStore(async () => ({ ok: true }));
    const batch = withRecords({ put: { 'plan/x': 1, 'evidence/odd': null, 'evidence/odder': 'text' } }, {
      evidence: [caller({ phase: 'authorized' }), caller({ phase: 'denied', outcome: 'deny', rulesFired: ['hold.check_back'] })],
    });
    const opts: CommitOptions = { onQueued: () => undefined };
    await view.observe(store).commit(batch, opts);
    expect(commits[0]!.batch).toBe(batch);
    expect(commits[0]!.opts).toBe(opts);
    expect(view.size).toBe(0);
  });

  it('durable: false (a post-dispatch record) keeps its options and counts when the store answers', async () => {
    const view = createAnalyticsView();
    const { store, commits } = fakeStore(async () => ({ ok: true }));
    const opts: CommitOptions = { durable: false };
    await view.observe(store).commit(completedBatch(), opts);
    expect(commits[0]!.opts).toBe(opts);
    expect(view.size).toBe(1);
  });

  it('a batch that missed its durable wait counts when it lands (onLate), once, and the caller\'s onLate still runs', async () => {
    const view = createAnalyticsView();
    const { store, commits } = fakeStore(async () => ({ ok: false, conflict: 'durable_timeout' }) as CommitResult);
    let late = 0;
    const onQueued = (): void => undefined;
    expect(await view.observe(store).commit(completedBatch(), { onQueued, onLate: () => (late += 1) })).toEqual({ ok: false, conflict: 'durable_timeout' });
    expect(view.size).toBe(0);
    const given = commits[0]!.opts!;
    expect(given.onQueued).toBe(onQueued);
    given.onLate!();
    given.onLate!();
    expect(late).toBe(2);
    expect(view.size).toBe(1);
    // Without an onLate of the caller's.
    const second = fakeStore(async () => ({ ok: false, conflict: 'durable_timeout' }) as CommitResult);
    await view.observe(second.store).commit(completedBatch());
    second.commits[0]!.opts!.onLate!();
    expect(view.size).toBe(2);
  });

  it('a batch that succeeded and then reports a late landing counts once', async () => {
    const view = createAnalyticsView();
    const { store, commits } = fakeStore(async () => ({ ok: true }));
    await view.observe(store).commit(completedBatch());
    commits[0]!.opts!.onLate!();
    expect(view.size).toBe(1);
  });

  it('every other method forwards, and the gate clock is kept (or absent, as on the store)', async () => {
    const view = createAnalyticsView();
    const { store, clock } = fakeStore(async () => ({ ok: true }));
    const observed = view.observe(store);
    expect((observed as unknown as { clock: unknown }).clock).toBe(clock);
    expect([observed.durability, observed.sharing]).toEqual(['memory', 'process']);
    expect(await observed.open()).toEqual({ records: 7 });
    expect(await observed.get('k')).toEqual({ version: 1, value: 'v' });
    const scanned: unknown[] = [];
    for await (const entry of observed.scan('k')) scanned.push(entry);
    expect(scanned).toEqual([['k', { version: 1, value: 'v' }]]);
    await expect(observed.close()).resolves.toBeUndefined();
    const bare = fakeStore(async () => ({ ok: true }), false);
    expect('clock' in view.observe(bare.store)).toBe(false);
  });
});

// ─── A gate over the in-memory store ─────────────────────────────────────────

const ALICE = testPrincipal({ subject: 'alice' }); // reader
const BOB = testPrincipal({ subject: 'bob' }); // writer: inherits reader
const CAROL = testPrincipal({ subject: 'carol' }); // admin: '*'
const MALLORY = testPrincipal({ subject: 'mallory' }); // no role
const ROLE_BY_SUBJECT = new Map([
  ['alice', 'reader'],
  ['bob', 'writer'],
  ['carol', 'admin'],
]);
const MEMORY_ROLES: RoleConfig = {
  reader: { tools: ['list_payments', 'get_balance'] },
  writer: { inherits: ['reader'], tools: ['create_customer'] },
  admin: '*',
};
const MEMORY_TOOLS = ['list_payments', 'get_balance', 'create_customer', 'delete_account', 'flaky_export'];

interface MemorySide {
  readonly gate: Gate;
  readonly engine: MCPackEngine;
  readonly store: StateStore;
  client(principal: Principal): Promise<GateClient>;
}

function memorySide(): MemorySide {
  const tools: BuildToolDefinition[] = MEMORY_TOOLS.map((name) => ({
    name,
    description: `${name.replace('_', ' ')} tool`,
    inputSchema: { type: 'object' },
    // flaky_export answers with a tool error; evidence keeps no result status, so it is still a completed call.
    handler: () => (name === 'flaky_export' ? { content: [{ type: 'text', text: 'export failed' }], isError: true } : `ran ${name}`),
  }));
  const { backend, toolDefinitions } = createBuildBackend(tools);
  const roles = snapshotRoleConfig(MEMORY_ROLES, MEMORY_TOOLS, { mode: 'enforce', allowAll: false });
  const engine = new MCPackEngine(toolDefinitions, { roles });
  const store = createMemoryStateStore();
  const gate = createGate({
    mode: 'enforce',
    engine,
    roles,
    roleOf: (principal) => ROLE_BY_SUBJECT.get(principal.subject),
    backend,
    toolNames: new Set(MEMORY_TOOLS),
    serverInfo: { name: 'analytics-view-test', version: '0.0.0' },
    store,
  });
  cleanups.push(() => {
    gate.destroy();
    engine.destroy();
  });
  return {
    gate,
    engine,
    store,
    async client(principal) {
      const client = await connectGate(gate, principal);
      clients.push(client);
      return client;
    },
  };
}

/** Every evidence record in a store, by its own key order. */
async function evidenceIn(store: StateStore): Promise<EvidenceRecord[]> {
  const out: EvidenceRecord[] = [];
  for await (const [, entry] of store.scan(EVIDENCE_PREFIX)) out.push(entry.value as EvidenceRecord);
  return out;
}

const sorted = <T>(rows: T[]): T[] => [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

describe('AN-1: calls and denials are the evidence records of a scripted run', () => {
  it('AN-1 (in memory): every allowed completion is a call and every refusal of a named tool a denial, nothing else', async () => {
    const side = memorySide();
    const alice = await side.client(ALICE);
    const bob = await side.client(BOB);
    const mallory = await side.client(MALLORY);

    expect(textOf(await alice.callTool('list_payments'))).toBe('ran list_payments');
    expect(textOf(await alice.callTool('call_tool', { name: 'get_balance', arguments: {} }))).toBe('ran get_balance');
    expect(textOf(await alice.callTool('create_customer'))).toBe('Unknown tool: create_customer'); // role
    expect(textOf(await alice.callTool('no_such_tool'))).toBe('Unknown tool: no_such_tool'); // unknown: hashed
    expect(textOf(await alice.callTool('call_tool', { name: 'search_tools', arguments: {} }))).toBe('Unknown tool: search_tools'); // reserved: hashed
    expect(textOf(await bob.callTool('create_customer'))).toBe('ran create_customer');
    expect(textOf(await mallory.callTool('list_payments'))).toBe('Unknown tool: list_payments'); // no role
    expect(await side.gate.callTool(CAROL, 'flaky_export', {}, signal())).toMatchObject({ isError: true }); // a completed call
    // Recorded, but no event: a check-back, a malformed call_tool, a raw-scan refusal, a refused declare_intent.
    await alice.callTool('list_payments', { hold_id: 'hold_unknown' });
    expect(textOf(await alice.callTool('call_tool', { nope: true }))).toBe(CALL_TOOL_SHAPE_ERROR);
    await side.gate.scanRefused(ALICE, 'duplicate_key');
    await alice.callTool('declare_intent', {});
    // A search is no decision: in memory, never in evidence.
    await alice.search({ query: 'payments' });

    const records = await evidenceIn(side.store);
    const callers = records.filter((r): r is CallerEvidenceRecord => 'principalKey' in r);
    // The excluded records are there: the view left them out, they were not missing.
    expect(callers.some((r) => r.phase === 'denied' && r.rulesFired.includes('hold.check_back'))).toBe(true);
    expect(callers.some((r) => r.phase === 'denied' && r.rulesFired.includes('call_tool.shape'))).toBe(true);
    expect(callers.some((r) => r.phase === 'denied' && r.tool === null)).toBe(true);
    expect(callers.some((r) => r.phase === 'plan' && r.outcome === 'deny')).toBe(true);

    const snap = side.engine.getAnalytics();
    const expected = expectedOf(records);
    expect(sorted(triples(snap).calls)).toEqual(sorted(expected.calls));
    expect(sorted(triples(snap).denials)).toEqual(sorted(expected.denials));
    // And what that is, in order.
    expect(snap.calls.map((e) => [e.tool, e.role])).toEqual([
      ['list_payments', 'reader'],
      ['get_balance', 'reader'],
      ['create_customer', 'writer'],
      ['flaky_export', 'admin'],
    ]);
    expect(snap.denials.map((e) => e.role)).toEqual(['reader', 'reader', 'reader', '']);
    expect(snap.denials.map((e) => e.tool).filter((t) => !t.startsWith('hmac-sha384:'))).toEqual(['create_customer', 'list_payments']);
    expect(snap.searches.map((e) => e.query)).toEqual(['payments']);
  });
});

describe('AN-2: role scoping (DEC-v11-09-02) is unchanged on the new source', () => {
  it('AN-2: role-scoped arrays drop events about tools the role cannot see (hashed names included); counts and dead tools as in v1.1', async () => {
    const side = memorySide();
    const alice = await side.client(ALICE);
    const bob = await side.client(BOB);
    const carol = await side.client(CAROL);

    await alice.callTool('list_payments');
    await alice.callTool('list_payments');
    await alice.callTool('get_balance');
    await alice.callTool('create_customer'); // denial, reader
    await alice.callTool('ghost_tool'); // denial, hashed, reader
    await bob.callTool('create_customer');
    await bob.callTool('delete_account'); // denial, writer
    await carol.callTool('delete_account');
    await alice.search({ query: 'payments' });
    await bob.search({ query: 'zzzz nothing matches' });

    const all = side.engine.getAnalytics();
    const hashed = all.denials.find((d) => d.tool.startsWith('hmac-sha384:'))!.tool;
    expect(hashed).toMatch(/^hmac-sha384:[^:]+:[0-9a-f]{96}$/);

    // Pr1: a role sees calls and denials of tools it can see; never a hashed name.
    const reader = side.engine.getAnalytics({ role: 'reader' });
    expect(reader.calls.map((c) => [c.tool, c.role])).toEqual([
      ['list_payments', 'reader'],
      ['list_payments', 'reader'],
      ['get_balance', 'reader'],
    ]);
    expect(reader.denials).toEqual([]);
    const writer = side.engine.getAnalytics({ role: 'writer' });
    expect(writer.calls.map((c) => c.tool)).toEqual(['list_payments', 'list_payments', 'get_balance', 'create_customer']);
    expect(writer.denials.map((d) => [d.tool, d.role])).toEqual([['create_customer', 'reader']]);
    // Pr2: searches and misses by author.
    expect(reader.searches.map((s) => s.query)).toEqual(['payments']);
    expect(reader.misses).toEqual([]);
    expect(writer.misses.map((m) => m.query)).toEqual(['zzzz nothing matches']);
    // Pr4: a '*' role sees everything, hashed names included.
    const admin = side.engine.getAnalytics({ role: 'admin' });
    expect(admin.calls).toHaveLength(all.calls.length);
    expect(admin.denials.map((d) => d.tool)).toEqual(['create_customer', hashed, 'delete_account']);

    // WR-01: a role's denialCount counts its own refusals; callCount the calls of tools it can see, by any role.
    expect(reader.summary.byRole['reader']).toEqual({
      searchCount: 1, callCount: 3, denialCount: 2, missCount: 0, topTools: ['list_payments', 'get_balance'], deadTools: [],
    });
    expect(writer.summary.byRole['writer']).toEqual({
      searchCount: 1, callCount: 4, denialCount: 1, missCount: 1, topTools: ['list_payments', 'get_balance', 'create_customer'], deadTools: [],
    });
    // Dead tools: visible and never called (by anyone); flaky_export only.
    expect(admin.summary.byRole['admin']!.deadTools).toEqual(['flaky_export']);
    expect(all.summary.byRole['admin']).toEqual(admin.summary.byRole['admin']);
    expect(Object.keys(all.summary.byRole).sort()).toEqual(['admin', 'reader', 'writer']);
    // A role-scoped snapshot is still only that role's summary.
    expect(Object.keys(reader.summary.byRole)).toEqual(['reader']);
  });
});

// ─── Through the journal ─────────────────────────────────────────────────────

const RULEBOOK: Rulebook = {
  version: 1,
  tools: {
    list_payments: { needsPlan: false },
    // sideEffects 'once' (the default): a tool error is still a completed allowed call.
    export_report: { needsPlan: false },
    // sideEffects 'none': a tool error is recorded as a failed call (completed, outcome deny), so no call.
    check_status: { needsPlan: false, sideEffects: 'none' },
    admin_reset: { needsPlan: false },
    record_payment: {
      needsPlan: true,
      effect: 'record payment note',
      measure: { arg: '/amount', unit: 'cents' },
      target: { arg: '/currency', canonicalise: ['trim', 'casefold'], pattern: '^[a-z]{3}$' },
      sideEffects: 'once',
    },
  },
  planApproverRole: 'approver',
  planCaps: { '*': { tools: { record_payment: { calls: 1_000, measure: 1_000_000 } }, maxExpiresInSeconds: 86_400 } },
} as Rulebook;

const JOURNAL_ROLES: MCPackConfig['roles'] = {
  agent: { tools: ['list_payments', 'record_payment', 'export_report', 'check_status'] },
  approver: { tools: '*' },
};

function journalTools(): BuildToolDefinition[] {
  return [
    {
      name: 'record_payment',
      description: 'Record a payment note',
      inputSchema: {
        type: 'object',
        properties: { amount: { type: 'integer', minimum: 0 }, currency: { type: 'string', maxLength: 8 }, note: { type: 'string', maxLength: 64 } },
        required: ['amount', 'currency'],
      },
      handler: () => 'recorded',
    },
    { name: 'list_payments', description: 'List payments', inputSchema: { type: 'object' }, handler: () => 'payments' },
    // Both answer with a tool error.
    { name: 'export_report', description: 'Export a report', inputSchema: { type: 'object' }, handler: () => ({ content: [{ type: 'text', text: 'no' }], isError: true }) },
    { name: 'check_status', description: 'Check a status', inputSchema: { type: 'object' }, handler: () => ({ content: [{ type: 'text', text: 'down' }], isError: true }) },
    { name: 'admin_reset', description: 'Reset everything', inputSchema: { type: 'object' }, handler: () => 'reset' },
  ] as BuildToolDefinition[];
}

/** Each started deployment's stop (an Assembled is frozen). */
const STOPS = new WeakMap<Assembled, () => Promise<void>>();

interface Deployment {
  readonly journalDir: string;
  start(): Promise<Assembled>;
}

/** A served build-mode deployment over a journal in its own temp directory; started again with the same keys and manifest. */
async function deployment(): Promise<Deployment> {
  const root = await mkdtemp(join(tmpdir(), 'mcpack-an-'));
  dirs.push(root);
  const k = (id: string) => ({ active: { id, key: randomBytes(32) } });
  const keys: DeploymentKeysConfig = { request: k('r1'), requestState: k('s1'), content: k('c1'), webhook: k('w1'), principal: k('p1') };
  const file = join(root, 'manifest.json');
  writeFileSync(
    file,
    JSON.stringify({
      mcpackManifest: 1,
      deployment: { id: 'an-test', generation: 1 },
      evidence: { profile: 'facts' },
      hooks: {},
      rulebook: RULEBOOK,
      tools: journalTools().map((tool) => manifestToolEntry(tool, 'local')),
    }),
  );
  const manifest = { file, hash: loadManifest(file).hash };
  const journalDir = join(root, 'journal');
  return {
    journalDir,
    async start() {
      const assembled = assembleEnforcing(
        { roles: JOURNAL_ROLES, defaultRole: 'agent', keys, manifest, journal: { dir: journalDir, fsyncProbe: 'off', durableWaitTimeoutMs: 30_000 } },
        {
          ...createBuildBackend(journalTools()),
          serverInfo: { name: 'an-test', version: '1.0.0' },
          journalIo: { allowTmpfsForTests: true, probe: async () => 'blocked' },
        },
      );
      const started = await startAssembled(assembled);
      let stopped = false;
      const stop = async () => {
        if (stopped) return;
        stopped = true;
        started.handle.destroy();
        await started.journal?.close();
      };
      cleanups.push(stop);
      STOPS.set(started, stop);
      return started;
    },
  };
}

/** Destroy the handle and close the journal (drained, so every record is on disk); once. */
const stop = (started: Assembled): Promise<void> => STOPS.get(started)!();

/** Every evidence record on disk, in order. */
async function evidenceOnDisk(journalDir: string): Promise<EvidenceRecord[]> {
  const out: EvidenceRecord[] = [];
  const report = await inspectJournal(join(journalDir, JOURNAL_FILE), createFileOps(), {
    onBatch: (batch) => {
      for (const record of batch.records) if (record.kind === 'evidence') out.push(record.record as unknown as EvidenceRecord);
    },
  });
  expect(report.damage).toBeNull();
  return out;
}

const call = (started: Assembled, name: string, args: Record<string, unknown> = {}) =>
  started.gate.callTool(started.stdioPrincipal, name, args, signal());

/** Declare a plan for record_payment; its handle. */
async function declarePlan(started: Assembled): Promise<string> {
  const declared = await call(started, 'declare_intent', {
    goal: 'record payment notes',
    tools: ['record_payment'],
    limits: { record_payment: { max_calls: 10, max_measure: 1_000 } },
    targets: { record_payment: ['usd'] },
    expires_in_seconds: 3600,
  });
  const plan = JSON.parse(textOf(declared)) as { status?: string; plan_handle?: string };
  expect(plan.status).toBe('approved');
  return plan.plan_handle!;
}

describe('AN-1: through the journal', () => {
  it('AN-1 (journal): getAnalytics() calls and denials equal the evidence records on disk, record for record', async () => {
    const d = await deployment();
    const started = await d.start();

    await started.engine.searchTools({ query: 'payments' }, { role: 'agent', owner: started.stdioPrincipal!.quotaKey });
    expect(textOf(await call(started, 'list_payments'))).toBe('payments');
    expect(await call(started, 'export_report')).toMatchObject({ isError: true }); // a completed allowed call all the same
    expect(await call(started, 'check_status')).toMatchObject({ isError: true }); // side-effect free: a failed call, no call
    expect(textOf(await call(started, 'admin_reset'))).toBe('Unknown tool: admin_reset');
    expect(textOf(await call(started, 'zz_unknown_tool'))).toBe('Unknown tool: zz_unknown_tool');
    expect(await call(started, 'record_payment', { amount: 1, currency: 'usd' })).toMatchObject({ isError: true }); // no plan
    await call(started, 'list_payments', { hold_id: 'hold_nope' }); // a check-back
    await call(started, 'call_tool', { name: 42 }); // malformed
    await started.gate.scanRefused(started.stdioPrincipal, 'too_deep'); // tool-less
    await call(started, 'declare_intent', { goal: 1 }); // a refused declare_intent
    const handle = await declarePlan(started);
    expect(textOf(await call(started, 'record_payment', { amount: 1, currency: 'usd', note: 'n', plan_handle: handle }))).toBe('recorded');

    const snap = started.engine.getAnalytics();
    expect(started.handle.getAnalytics()).toEqual(snap);
    await stop(started);

    const onDisk = await evidenceOnDisk(d.journalDir);
    expect(triples(snap)).toEqual(expectedOf(onDisk));
    // The records the view left out are on disk.
    const callers = onDisk.filter((r): r is CallerEvidenceRecord => 'principalKey' in r);
    expect(callers.find((r) => r.phase === 'completed' && r.tool === 'check_status')).toMatchObject({ outcome: 'deny', rulesFired: ['quota.failed'] });
    expect(callers.filter((r) => r.phase === 'denied').map((r) => r.rulesFired[0])).toEqual(
      expect.arrayContaining(['hold.check_back', 'call_tool.shape', 'raw_scan.too_deep']),
    );
    expect(callers.some((r) => r.phase === 'plan' && r.outcome === 'deny')).toBe(true);
    expect(snap.calls.map((e) => [e.tool, e.role])).toEqual([
      ['list_payments', 'agent'],
      ['export_report', 'agent'],
      ['record_payment', 'agent'],
    ]);
    expect(snap.denials.map((e) => e.tool)).toEqual(['admin_reset', expect.stringMatching(/^hmac-sha384:c1:[0-9a-f]{96}$/), 'record_payment']);
    expect(snap.searches.map((e) => e.query)).toEqual(['payments']);
  });
});

describe('AN-3: records another copy wrote on the same journal', () => {
  it('AN-3: another store instance\'s records join the view when applied as catch-up reads them; own records are not counted twice', async () => {
    const d = await deployment();
    // Copy A: two calls and a denial, then gone.
    const a = await d.start();
    await call(a, 'list_payments');
    await call(a, 'export_report');
    await call(a, 'admin_reset');
    const aSnap = a.engine.getAnalytics();
    await stop(a);

    // Copy B: another file store instance over the same journal. Its view starts empty, like v1.1's events.
    const b = await d.start();
    expect(b.engine.getAnalytics().calls).toEqual([]);
    // Catch-up hands the view what it read that another copy wrote.
    const read = await b.journal!.store()!.readAfter(0, { limit: 100_000 });
    b.engine.analyticsView.applyJournal(read);
    expect(triples(b.engine.getAnalytics())).toEqual(triples(aSnap));
    // B's own records join as B commits them.
    await call(b, 'list_payments');
    await call(b, 'zz_unknown_tool');
    const bSnap = b.engine.getAnalytics();
    await stop(b);

    // Both copies' records, once each, and nothing else.
    expect(triples(bSnap)).toEqual(expectedOf(await evidenceOnDisk(d.journalDir)));
    expect(bSnap.calls.map((e) => e.tool)).toEqual(['list_payments', 'export_report', 'list_payments']);
    expect(bSnap.denials).toHaveLength(2);
    expect(bSnap.summary.byRole['agent']!.callCount).toBe(3);
  });
});

describe('AN-4: hashed names, and no query text in evidence', () => {
  it('AN-4: an unknown tool\'s denial shows its keyed hash, never the name, and no journal file holds the query or the name', async () => {
    const d = await deployment();
    const started = await d.start();
    const query = 'qq-marker-query-19-11';
    const unknown = 'zz-marker-unknown-19-11';

    const found = await started.engine.searchTools({ query }, { role: 'agent', owner: started.stdioPrincipal!.quotaKey });
    expect(found).toBeDefined();
    expect(textOf(await call(started, unknown))).toBe(`Unknown tool: ${unknown}`);
    expect(textOf(await call(started, 'call_tool', { name: unknown, arguments: {} }))).toBe(`Unknown tool: ${unknown}`);
    const snap = started.handle.getAnalytics();
    await stop(started);

    // The denial names the keyed hash, the same both ways, as the record does.
    expect(snap.denials).toHaveLength(2);
    const [first, second] = snap.denials;
    expect(first!.tool).toMatch(/^hmac-sha384:c1:[0-9a-f]{96}$/);
    expect(second!.tool).toBe(first!.tool);
    const denied = (await evidenceOnDisk(d.journalDir)).filter((r): r is CallerEvidenceRecord => r.phase === 'denied');
    expect(denied.map((r) => [r.tool, r.toolBytes])).toEqual([
      [first!.tool, Buffer.byteLength(unknown)],
      [first!.tool, Buffer.byteLength(unknown)],
    ]);
    // Never the name in a call or denial; the query only in the in-memory searches.
    expect(JSON.stringify({ calls: snap.calls, denials: snap.denials, summary: snap.summary })).not.toContain(unknown);
    expect(snap.searches.map((s) => s.query)).toEqual([query]);
    expect(snap.misses.map((s) => s.query)).toEqual([query]);

    // Nothing the journal directory holds has either string.
    const files = (await readdir(d.journalDir, { recursive: true, withFileTypes: true })).filter((e) => e.isFile());
    expect(files.map((e) => e.name)).toContain(JOURNAL_FILE);
    for (const entry of files) {
      const bytes = await readFile(join(entry.parentPath, entry.name));
      expect(bytes.includes(query), entry.name).toBe(false);
      expect(bytes.includes(unknown), entry.name).toBe(false);
    }
  });

  it('AN-4 (in memory): without configured keys the name is hashed under the copy\'s own key, never shown', async () => {
    const side = memorySide();
    const alice = await side.client(ALICE);
    await alice.callTool('zz-marker-unknown-memory');
    const snap = side.engine.getAnalytics();
    expect(snap.denials.map((d) => d.tool)).toEqual([expect.stringMatching(/^hmac-sha384:[^:]+:[0-9a-f]{96}$/)]);
    expect(JSON.stringify(snap)).not.toContain('zz-marker-unknown-memory');
  });
});
